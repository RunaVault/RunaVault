import { CognitoIdentityProviderClient, AdminListGroupsForUserCommand, ListUsersCommand } from "@aws-sdk/client-cognito-identity-provider";
import { verifyToken, formatResponse, getAuthToken, requireAdmin } from "/opt/utils.js";

const poolData = {
  userPoolId: process.env.USER_POOL_ID,
  region: process.env.AWS_REGION,
};

const cognito = new CognitoIdentityProviderClient({ region: poolData.region });

const toOption = (group) => ({ value: group.GroupName, label: group.GroupName });

// Follow NextToken pagination recursively so each page is requested in order.
const listGroupsForUser = async (username, nextToken) => {
  const response = await cognito.send(new AdminListGroupsForUserCommand({
    UserPoolId: poolData.userPoolId,
    Username: username,
    Limit: 60,
    ...(nextToken && { NextToken: nextToken }),
  }));
  const groups = response.Groups.map(toOption);
  return response.NextToken
    ? groups.concat(await listGroupsForUser(username, response.NextToken))
    : groups;
};

const withGroups = async (user) => ({
  username: user.Username,
  email: user.Attributes.find(attr => attr.Name === 'email')?.Value,
  enabled: user.Enabled,
  status: user.UserStatus,
  groups: await listGroupsForUser(user.Username),
});

const listAllUsersWithGroups = async (nextToken) => {
  const response = await cognito.send(new ListUsersCommand({
    UserPoolId: poolData.userPoolId,
    Limit: 60,
    ...(nextToken && { NextToken: nextToken }),
  }));
  const users = await Promise.all(response.Users.map(withGroups));
  return response.NextToken
    ? users.concat(await listAllUsersWithGroups(response.NextToken))
    : users;
};

// Support GET with query params (production) and POST with body (tests/legacy)
const readRequest = (event) => {
  const queryParams = event.queryStringParameters || {};
  const request = {
    username: queryParams.username,
    listAllUsers: queryParams.listAllUsers === "true",
  };
  if (request.username || request.listAllUsers || !event.body) {
    return request;
  }
  try {
    const body = JSON.parse(event.body);
    return { username: body.username, listAllUsers: !!body.listAllUsers };
  } catch {
    // ignore parse errors, proceed with query params only
    return request;
  }
};

export const handler = async (event) => {
  try {
    const token = getAuthToken(event);
    const decoded = await verifyToken(token);
    await requireAdmin(decoded);

    const { username, listAllUsers } = readRequest(event);

    if (listAllUsers) {
      return formatResponse(200, { users: await listAllUsersWithGroups() });
    }

    if (!username) {
      return formatResponse(400, { message: "Username is required when not listing all users" });
    }

    return formatResponse(200, { groups: await listGroupsForUser(username) });

  } catch (error) {
    const statusCode = error.statusCode || (error.message.includes("Unauthorized") ? 401 : 500);
    return formatResponse(statusCode, {
      message: error.message || "Internal Server Error"
    });
  }
};
