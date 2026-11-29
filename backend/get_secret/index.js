import { DynamoDBClient, GetItemCommand, QueryCommand } from "@aws-sdk/client-dynamodb";
import { verifyToken, formatResponse, parseBody, getAuthToken } from "/opt/utils.js";

const dynamoDB = new DynamoDBClient({});
const TABLE_PREFIX = process.env.TABLE_PREFIX || "RunaVault_";

// API Gateway may deliver cognito:groups as an array, a JSON array string,
// "[a b]" or a space-separated string. Normalise all of them to string[].
const parseGroupsString = (value) => {
  if (value.startsWith("[")) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Not valid JSON (e.g. "[Admin Users]"): fall through to whitespace split
    }
  }
  return value.split(/\s+/);
};

const normalizeGroups = (claim) => {
  const groups = typeof claim === "string" ? parseGroupsString(claim) : claim || [];
  return groups.flat()
    .map(group => (typeof group === "string" ? group.replaceAll(/[[\]]/g, "").trim() : group))
    .filter(Boolean);
};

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

// Check the caller's groups in order and return the first matching share.
const findGroupSharedSecret = async (userGroups, site, subdirectory, index = 0) => {
  if (index >= userGroups.length) return null;

  const group = userGroups[index];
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

  const item = groupQueryResponse.Items?.find(i => i.site.S.split("#")[0] === site);
  if (item) {
    return { item, encryptedPasswordData: groupPasswordData(item, group) };
  }
  return findGroupSharedSecret(userGroups, site, subdirectory, index + 1);
};

const findSecret = async ({ userId, userGroups, site, subdirectory }) => {
  const ownItem = await findOwnSecret(userId, buildCompositeKey(site, subdirectory));
  if (ownItem) {
    return { item: ownItem, encryptedPasswordData: ownItem.password?.S };
  }
  return findGroupSharedSecret(userGroups, site, subdirectory);
};

const statusFromError = (error) => {
  if (error.message.includes("Unauthorized")) return 401;
  if (error.message.includes("Forbidden")) return 403;
  return 500;
};

export const handler = async (event) => {
  try {
    const token = getAuthToken(event);
    await verifyToken(token);

    const userClaims = event.requestContext?.authorizer?.jwt?.claims;
    if (!userClaims?.sub) {
      return formatResponse(403, { message: "Forbidden - Invalid Token" });
    }

    const body = parseBody(event.body);
    if (!body.site) {
      return formatResponse(400, { message: "Missing site parameter" });
    }
    const { site, subdirectory = "" } = body;

    const found = await findSecret({
      userId: userClaims.sub,
      userGroups: normalizeGroups(userClaims["cognito:groups"]),
      site,
      subdirectory: subdirectory === "default" ? "" : subdirectory,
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
