import { DynamoDBClient, GetItemCommand, QueryCommand } from "@aws-sdk/client-dynamodb";
import { verifyToken, formatResponse, parseBody, getAuthToken, getCurrentGroups } from "/opt/utils.js";

const dynamoDB = new DynamoDBClient({});
const TABLE_PREFIX = process.env.TABLE_PREFIX || "RunaVault_";

const buildCompositeKey = (site, subdirectory) =>
  subdirectory ? `${site}#${subdirectory}` : site;

const findOwnSecret = async (userId, compositeKey) => {
  const dynamoResponse = await dynamoDB.send(
    new GetItemCommand({
      TableName: `${TABLE_PREFIX}passwords`,
      Key: {
        user_id: { S: userId },
        site: { S: compositeKey },
      },
    })
  );
  if (dynamoResponse.Item) return dynamoResponse.Item;

  const queryResponse = await dynamoDB.send(
    new QueryCommand({
      TableName: `${TABLE_PREFIX}passwords`,
      KeyConditionExpression: "user_id = :user_id AND site = :site",
      ExpressionAttributeValues: {
        ":user_id": { S: userId },
        ":site": { S: compositeKey },
      },
    })
  );
  return queryResponse.Items?.[0];
};

// Return the group-specific ciphertext (falling back to the owner's) for a group share.
const groupPasswordData = (item, group) => {
  const parsedPasswordData = JSON.parse(item.password.S);
  const groupEncryptedPassword = parsedPasswordData.sharedWith?.groups?.find(
    g => g.groupId === group
  )?.encryptedPassword;
  return JSON.stringify({
    encryptedPassword: groupEncryptedPassword || parsedPasswordData.encryptedPassword,
    sharedWith: parsedPasswordData.sharedWith,
  });
};

const passwordIdOf = (item) => item.password_id?.S || item.site.S.split(/#group:|#user:/)[0].split("#").at(-1);

// Collect the group shares of the caller's groups that match the request. The owner
// (user_id) and password_id, when given, must match too: another member of the group
// can share an item with the same site name, so the site alone does not name a secret.
const findGroupSharedSecret = async (userGroups, { site, subdirectory, ownerId, passwordId }) => {
  const candidates = [];
  for (const group of userGroups) {
    const groupQueryResponse = await dynamoDB.send(
      new QueryCommand({
        TableName: `${TABLE_PREFIX}passwords`,
        IndexName: "shared_with_groups-index",
        KeyConditionExpression: "shared_with_groups = :group_id",
        FilterExpression: "subdirectory = :subdirectory",
        ExpressionAttributeValues: {
          ":group_id": { S: group },
          ":subdirectory": { S: subdirectory || "default" },
        },
      })
    );
    for (const item of groupQueryResponse.Items || []) {
      if (item.site.S.split("#")[0] !== site) continue;
      if (ownerId && item.user_id?.S !== ownerId) continue;
      if (passwordId && passwordIdOf(item) !== passwordId) continue;
      candidates.push({ item, group });
    }
  }
  if (candidates.length === 0) return null;

  const secrets = new Set(candidates.map(({ item }) => `${item.user_id?.S}#${passwordIdOf(item)}`));
  if (secrets.size > 1) {
    throw Object.assign(
      new Error("Conflict: More than one shared secret matches. Give user_id and password_id"),
      { statusCode: 409 }
    );
  }
  const { item, group } = candidates[0];
  return { item, encryptedPasswordData: groupPasswordData(item, group) };
};

const findSecret = async ({ userId, decoded, site, subdirectory, ownerId, passwordId }) => {
  if (!ownerId || ownerId === userId) {
    const ownItem = await findOwnSecret(userId, buildCompositeKey(site, subdirectory));
    if (ownItem) {
      return { item: ownItem, encryptedPasswordData: ownItem.password?.S };
    }
  }
  // Group access follows the caller's membership in Cognito now, not the token claim.
  const userGroups = await getCurrentGroups(decoded);
  return findGroupSharedSecret(userGroups, { site, subdirectory, ownerId, passwordId });
};

const statusFromError = (error) => {
  if (error.statusCode) return error.statusCode;
  if (error.message.includes("Unauthorized")) return 401;
  if (error.message.includes("Forbidden")) return 403;
  return 500;
};

export const handler = async (event) => {
  try {
    const token = getAuthToken(event);
    const decoded = await verifyToken(token);

    const userClaims = event.requestContext?.authorizer?.jwt?.claims;
    if (!userClaims?.sub) {
      return formatResponse(403, { message: "Forbidden - Invalid Token" });
    }

    const body = parseBody(event.body);
    if (!body.site) {
      return formatResponse(400, { message: "Missing site parameter" });
    }
    const { site, subdirectory = "", user_id: ownerId, password_id: passwordId } = body;

    const found = await findSecret({
      userId: userClaims.sub,
      decoded,
      site,
      subdirectory: subdirectory === "default" ? "" : subdirectory,
      ownerId,
      passwordId,
    });

    if (!found) {
      return formatResponse(404, { message: "Password not found" });
    }

    const { item, encryptedPasswordData } = found;
    if (!encryptedPasswordData) {
      return formatResponse(500, { message: "Secret data is incomplete in the database" });
    }

    return formatResponse(200, {
      site,
      username: item.username.S,
      subdirectory: item.subdirectory?.S || "default",
      password: encryptedPasswordData,
    });

  } catch (error) {
    console.error("Error:", error);
    return formatResponse(statusFromError(error), {
      message: error.message || "Internal Server Error"
    });
  }
};
