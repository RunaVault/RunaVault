import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
} from "@aws-sdk/client-dynamodb";
import { verifyToken, formatResponse, parseBody, getAuthToken } from "/opt/utils.js";
import { v4 as uuidv4 } from 'uuid';

const dynamoDB = new DynamoDBClient({});
const TABLE_PREFIX = process.env.TABLE_PREFIX || "RunaVault_";

const MAX_NOTES_LENGTH = 500;

// Normalise the encrypted password payload to the string stored in DynamoDB.
// Throws on malformed JSON so the handler can reply 400.
const serializePassword = (rawPassword) => {
  if (typeof rawPassword === "object" && rawPassword !== null) {
    // Frontend sent a parsed object — serialize it back to a string for storage
    return JSON.stringify(rawPassword);
  }
  if (typeof rawPassword !== "string") {
    return JSON.stringify(rawPassword);
  }
  if (rawPassword.startsWith("{")) {
    JSON.parse(rawPassword); // reject malformed JSON before storing it
  }
  return rawPassword;
};

const orNone = (list) => (Array.isArray(list) && list.length > 0 ? list : ["NONE"]);
const withoutNone = (list) => (list[0] === "NONE" ? [] : list);

// Write one item per share target (group or user) with a conditional put.
const putShareItem = (userId, baseDynamoItem, baseCompositeKey, kind, target) => {
  const compositeKey = `${baseCompositeKey}#${kind}:${target}`;
  const dynamoItem = {
    ...baseDynamoItem,
    site: { S: compositeKey },
    shared_with_groups: { S: kind === "group" ? target : "NONE" },
    shared_with_users: { S: kind === "user" ? target : "NONE" },
  };
  return dynamoDB.send(
    new PutItemCommand({
      TableName: `${TABLE_PREFIX}passwords`,
      Item: dynamoItem,
      ConditionExpression: "attribute_not_exists(user_id) AND attribute_not_exists(site)",
    })
  ).catch((conditionError) => {
    if (conditionError.name === "ConditionalCheckFailedException") {
      throw new Error(`An item with user_id ${userId} and site ${compositeKey} already exists for ${kind} ${target}`);
    }
    throw conditionError;
  });
};

const toResponseBody = (item, users, groups) => ({
  site: item.site.S,
  username: item.username.S,
  password: item.password.S,
  encrypted: item.encrypted.BOOL,
  sharedWith: {
    users: withoutNone(users),
    groups: withoutNone(groups),
    roles: Object.fromEntries(
      Object.entries(item.shared_with_roles.M || {}).map(([k, v]) => [k, v.S])
    ),
  },
  subdirectory: item.subdirectory.S,
  notes: item.notes.S,
  tags: item.tags.SS[0] === "NONE" ? [] : item.tags.SS,
  favorite: item.favorite.BOOL,
  version: Number.parseInt(item.version.N, 10),
  last_modified: item.last_modified.S,
  password_id: item.password_id.S,
});

const statusFromError = (error) => {
  if (error.message.includes("Unauthorized")) return 401;
  if (error.message.includes("not found")) return 404;
  return 500;
};

export const handler = async (event) => {
  try {
    const token = getAuthToken(event);
    const decoded = await verifyToken(token);
    const userId = decoded.sub;
    const body = parseBody(event.body || "{}");
    const {
      site,
      username,
      password: rawPassword,
      encrypted = true,
      sharedWith = { users: [], groups: [], roles: {} },
      subdirectory = "",
      notes = "",
      tags = [],
      favorite = false,
      version = 1,
    } = body;
    if (!site || !username || !rawPassword) {
      return formatResponse(400, {
        message: "Missing required parameters: site, username, and password are required",
      });
    }
    if (notes && notes.length > MAX_NOTES_LENGTH) {
      return formatResponse(400, {
        message: `Notes cannot exceed ${MAX_NOTES_LENGTH} characters`
      });
    }
    let passwordString;
    try {
      passwordString = serializePassword(rawPassword);
    } catch (e) {
      console.error("Failed to parse password:", e);
      return formatResponse(400, { message: "Invalid password format" });
    }

    const lastModified = new Date().toISOString();
    const passwordId = uuidv4();
    const sortKeyPrefix = subdirectory ? `${site}#${subdirectory}` : site;
    const baseCompositeKey = `${sortKeyPrefix}#${passwordId}`;

    const baseDynamoItem = {
      user_id: { S: userId },
      username: { S: username },
      password: { S: passwordString },
      encrypted: { BOOL: encrypted },
      shared_with_roles: {
        M: Object.fromEntries(
          Object.entries(sharedWith.roles).map(([k, v]) => [k, { S: v }])
        ),
      },
      subdirectory: { S: subdirectory || "default" },
      last_modified: { S: lastModified },
      notes: { S: notes },
      tags: { SS: tags.length ? tags : ["NONE"] },
      favorite: { BOOL: favorite },
      version: { N: version.toString() },
      password_id: { S: passwordId },
    };

    const groups = orNone(sharedWith.groups);
    const users = orNone(sharedWith.users);

    await Promise.all([
      ...groups.map((group) => putShareItem(userId, baseDynamoItem, baseCompositeKey, "group", group)),
      ...users.map((sharedUser) => putShareItem(userId, baseDynamoItem, baseCompositeKey, "user", sharedUser)),
    ]);

    const firstKey = groups[0] === "NONE"
      ? `${baseCompositeKey}#user:${users[0]}`
      : `${baseCompositeKey}#group:${groups[0]}`;
    const dynamoResponse = await dynamoDB.send(
      new GetItemCommand({
        TableName: `${TABLE_PREFIX}passwords`,
        Key: { user_id: { S: userId }, site: { S: firstKey } },
      })
    );

    if (!dynamoResponse.Item) {
      return formatResponse(404, { message: "Password not found after creation" });
    }

    return formatResponse(200, toResponseBody(dynamoResponse.Item, users, groups));
  } catch (error) {
    console.error("Error:", error);
    return formatResponse(statusFromError(error), { message: error.message || "Internal Server Error" });
  }
};
