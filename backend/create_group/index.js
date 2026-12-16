import { CognitoIdentityProviderClient, CreateGroupCommand, GetGroupCommand } from "@aws-sdk/client-cognito-identity-provider";
import { verifyToken, formatResponse, parseBody, getAuthToken, requireAdmin } from "/opt/utils.js";
import { removeGroupShares } from "/opt/groupShares.js";

const cognitoClient = new CognitoIdentityProviderClient({});

const groupExists = async (groupName) => {
  try {
    await cognitoClient.send(new GetGroupCommand({ GroupName: groupName, UserPoolId: process.env.USER_POOL_ID }));
    return true;
  } catch (error) {
    if (error.name === "ResourceNotFoundException") return false;
    throw error;
  }
};

export const handler = async (event) => {
  try {
    const token = getAuthToken(event);
    const decodedToken = await verifyToken(token);

    await requireAdmin(decodedToken);

    const body = parseBody(event.body);
    const { groupName, description, precedence, roleArn } = body;

    if (!groupName) {
      return formatResponse(400, { message: "Missing groupName parameter" });
    }

    // "NONE" marks unshared items in the shared_with_groups index: a group with that
    // name would see every user's unshared secrets.
    if (groupName === "NONE") {
      return formatResponse(400, { message: "Invalid groupName: NONE is reserved" });
    }

    if (typeof groupName !== "string") {
      return formatResponse(400, { message: "Invalid groupName parameter" });
    }

    // Never clean up the shares of a group that exists.
    if (await groupExists(groupName)) {
      return formatResponse(409, { message: "A group with this name already exists" });
    }

    // Shares that a deleted group of this name left (its cleanup failed) must not pass
    // to the new group.
    const removedShares = await removeGroupShares(groupName);
    if (removedShares > 0) {
      console.warn("Removed shares left by a deleted group before creating it again:", removedShares);
    }

    await cognitoClient.send(new CreateGroupCommand({
      GroupName: groupName,
      UserPoolId: process.env.USER_POOL_ID,
      Description: description || undefined,
      Precedence: precedence || undefined,
      RoleArn: roleArn || undefined,
    }));

    return formatResponse(200, { message: "Group created successfully" });
  } catch (error) {
    console.error("Error:", error);
    const statusCode = error.statusCode || (error.message.includes("Unauthorized") ? 401 : 500);
    return formatResponse(statusCode, { message: error.message || "Internal Server Error" });
  }
};
