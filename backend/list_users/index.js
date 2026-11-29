import { CognitoIdentityProviderClient, ListUsersCommand } from "@aws-sdk/client-cognito-identity-provider";
import { verifyToken, formatResponse, getAuthToken } from "/opt/utils.js";

const poolData = {
  userPoolId: process.env.USER_POOL_ID,
  region: process.env.AWS_REGION,
};

const cognito = new CognitoIdentityProviderClient({ region: poolData.region });

const attributeValue = (user, name) => user.Attributes.find((attr) => attr.Name === name)?.Value;

const toUser = (user) => ({
  username: user.Username,
  email: attributeValue(user, "email") || "No email",
  given_name: attributeValue(user, "given_name") || "",
  family_name: attributeValue(user, "family_name") || "",
});

const fullName = (user) => `${user.given_name || ''} ${user.family_name || ''}`.trim();

const userLabel = (user) => {
  const name = fullName(user);
  if (!user.email.includes('@') || !name) return user.email;
  return `${name} (${user.email})`;
};

// Users with a name come first (sorted by name), then users sorted by email.
const compareUsers = (a, b) => {
  const nameA = fullName(a);
  const nameB = fullName(b);
  if (nameA && nameB) return nameA.localeCompare(nameB);
  if (nameA) return -1;
  if (nameB) return 1;
  return a.email.localeCompare(b.email);
};

// Follow PaginationToken recursively so each page is requested in order.
const listAllUsers = async (paginationToken) => {
  const response = await cognito.send(new ListUsersCommand({
    UserPoolId: poolData.userPoolId,
    AttributesToGet: ["email", "given_name", "family_name"],
    Limit: 60,
    ...(paginationToken && { PaginationToken: paginationToken }),
  }));
  const users = response.Users.map(toUser);
  return response.PaginationToken
    ? users.concat(await listAllUsers(response.PaginationToken))
    : users;
};

export const handler = async (event) => {
  try {
    const token = getAuthToken(event);
    await verifyToken(token);

    const users = await listAllUsers();

    return formatResponse(200, {
      users: users
        .map((user) => ({
          value: user.username,
          label: userLabel(user),
          email: user.email,
          given_name: user.given_name,
          family_name: user.family_name
        }))
        .sort(compareUsers),
    });

  } catch (error) {
    const statusCode = error.message.includes("Unauthorized") ? 401 : 500;
    return formatResponse(statusCode, {
      message: error.message || "Internal Server Error"
    });
  }
};
