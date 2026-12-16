import { CognitoIdentityProviderClient, DeleteGroupCommand } from "@aws-sdk/client-cognito-identity-provider";
import { verifyToken, formatResponse, parseBody, getAuthToken, requireAdmin } from "/opt/utils.js";
import { removeGroupShares } from "/opt/groupShares.js";

const cognitoClient = new CognitoIdentityProviderClient({});

// Delete the group first: once it is gone, nobody is a member, so its shares grant
// nothing. Then remove the shares. If that fails or times out, deleting the same
// group again finishes it, and create_group removes what is left before it creates a
// group of that name.
export const handler = async (event) => {
  try {
    const token = getAuthToken(event);
    const decodedToken = await verifyToken(token);

    await requireAdmin(decodedToken);

    const body = parseBody(event.body);
    const { groupName } = body;

    if (!groupName || typeof groupName !== "string") {
      return formatResponse(400, { message: "Missing groupName parameter" });
    }

    // "NONE" is the placeholder value of unshared items, not a real share.
    if (groupName === "NONE") {
      return formatResponse(400, { message: "Invalid groupName" });
    }

    if (groupName.toLowerCase() === "admin") {
      return formatResponse(400, {
        message: "Cannot delete the Admin group"
      });
    }

    let groupExisted = true;
    try {
      await cognitoClient.send(new DeleteGroupCommand({
        GroupName: groupName,
        UserPoolId: process.env.USER_POOL_ID,
      }));
    } catch (error) {
      // Already deleted by an earlier request whose cleanup did not finish.
      if (error.name !== "ResourceNotFoundException") throw error;
      groupExisted = false;
    }

    let removedShares;
    try {
      removedShares = await removeGroupShares(groupName);
    } catch (error) {
      console.error("Removing the shares of a deleted group failed:", error.name, error.message);
      return formatResponse(500, {
        message: "The group was deleted, but removing its shares failed. Delete the group again to finish",
      });
    }

    if (!groupExisted && removedShares === 0) {
      return formatResponse(404, { message: "Group not found" });
    }
    return formatResponse(200, { message: "Group deleted successfully", removedShares });
  } catch (error) {
    console.error("Error:", error);
    const statusCode = error.statusCode || (error.message.includes("Unauthorized") ? 401 : 500);
    return formatResponse(statusCode, {
      message: error.message || "Internal Server Error"
    });
  }
};
