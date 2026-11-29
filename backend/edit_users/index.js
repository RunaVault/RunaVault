import { CognitoIdentityProviderClient, AdminDeleteUserCommand, AdminUpdateUserAttributesCommand, AdminResetUserPasswordCommand, AdminGetUserCommand, AdminCreateUserCommand } from "@aws-sdk/client-cognito-identity-provider";
import { verifyToken, formatResponse, parseBody, getAuthToken } from "/opt/utils.js";

const poolData = {
  userPoolId: process.env.USER_POOL_ID,
  region: process.env.AWS_REGION,
};

const cognito = new CognitoIdentityProviderClient({ region: poolData.region });

const ATTRIBUTE_FIELDS = [
  ["newUsername", "email"],
  ["given_name", "given_name"],
  ["family_name", "family_name"],
];

const buildUserAttributes = (body) =>
  ATTRIBUTE_FIELDS
    .filter(([field]) => body[field])
    .map(([field, name]) => ({ Name: name, Value: body[field] }));

// Users in FORCE_CHANGE_PASSWORD state (never logged in) cannot use
// AdminResetUserPasswordCommand — it only works for CONFIRMED users.
// For those users we re-issue a new temporary password instead.
const resetUserPassword = async (username) => {
  const userDetails = await cognito.send(new AdminGetUserCommand({
    UserPoolId: poolData.userPoolId,
    Username: username,
  }));

  if (userDetails.UserStatus === "FORCE_CHANGE_PASSWORD") {
    // AdminCreateUser RESEND requires the email address as username
    // (pool uses email as username_attributes), but the frontend may
    // pass the sub (UUID). Extract the email from the user record.
    const emailAttr = userDetails.UserAttributes?.find(a => a.Name === "email");
    await cognito.send(new AdminCreateUserCommand({
      UserPoolId: poolData.userPoolId,
      Username: emailAttr?.Value || username,
      MessageAction: "RESEND",
    }));
    return;
  }

  // CONFIRMED users: trigger the standard reset flow which sends
  // a verification code to the user's email.
  await cognito.send(new AdminResetUserPasswordCommand({
    UserPoolId: poolData.userPoolId,
    Username: username,
  }));
};

const editUser = async (body) => {
  const userAttributes = buildUserAttributes(body);
  if (userAttributes.length > 0) {
    await cognito.send(new AdminUpdateUserAttributesCommand({
      UserPoolId: poolData.userPoolId,
      Username: body.username,
      UserAttributes: userAttributes,
    }));
  }
  if (body.password) {
    await resetUserPassword(body.username);
  }
};

export const handler = async (event) => {
  try {
    const token = getAuthToken(event);
    const decodedToken = await verifyToken(token);

    const userGroups = decodedToken["cognito:groups"] || [];
    if (!userGroups.includes("Admin")) {
      return formatResponse(403, { message: "Forbidden: Only Admin users can perform this action" });
    }

    const body = parseBody(event.body);
    if (!body.username) {
      return formatResponse(400, { message: "Username is required" });
    }

    if (body.deleteUser) {
      await cognito.send(new AdminDeleteUserCommand({
        UserPoolId: poolData.userPoolId,
        Username: body.username,
      }));
      return formatResponse(200, { message: "User deleted successfully" });
    }

    if (body.editUser) {
      await editUser(body);
      return formatResponse(200, { message: "User updated successfully" });
    }

    return formatResponse(400, { message: "No valid action specified (delete or edit)" });

  } catch (error) {
    console.error("Error:", error.message);
    const statusCode = error.message.includes("Unauthorized") ? 401 : 500;
    return formatResponse(statusCode, {
      message: error.message || "Internal Server Error"
    });
  }
};
