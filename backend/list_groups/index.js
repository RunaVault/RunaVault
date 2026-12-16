import { CognitoIdentityProviderClient, ListGroupsCommand } from "@aws-sdk/client-cognito-identity-provider";
import { verifyToken, formatResponse, getAuthToken, requireAdmin } from "/opt/utils.js";

const poolData = {
  userPoolId: process.env.USER_POOL_ID,
  region: process.env.AWS_REGION,
};

const cognito = new CognitoIdentityProviderClient({ region: poolData.region });

// Follow NextToken pagination recursively so each page is requested in order.
const listAllGroups = async (nextToken) => {
  const response = await cognito.send(new ListGroupsCommand({
    UserPoolId: poolData.userPoolId,
    Limit: 60,
    ...(nextToken && { NextToken: nextToken }),
  }));
  const groups = response.Groups.map(group => ({ GroupName: group.GroupName }));
  return response.NextToken ? groups.concat(await listAllGroups(response.NextToken)) : groups;
};

export const handler = async (event) => {
  try {
    const token = getAuthToken(event);
    const decoded = await verifyToken(token);
    await requireAdmin(decoded);

    const groups = await listAllGroups();
    groups.sort((a, b) => a.GroupName.localeCompare(b.GroupName));

    return formatResponse(200, {
      groups: groups.map(group => ({ value: group.GroupName, label: group.GroupName })),
    });

  } catch (error) {
    const statusCode = error.statusCode || (error.message.includes("Unauthorized") ? 401 : 500);
    return formatResponse(statusCode, { 
      message: error.message || "Internal Server Error" 
    });
  }
};