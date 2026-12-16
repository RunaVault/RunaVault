import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
} from "@aws-sdk/client-dynamodb";
import {
  verifyToken, formatResponse, parseBody, getAuthToken,
  getCurrentGroups, normalizeShareTargets, HttpError,
} from "/opt/utils.js";
import { v4 as uuidv4 } from 'uuid';

const dynamoDB = new DynamoDBClient({});
const TABLE_PREFIX = process.env.TABLE_PREFIX || "RunaVault_";

const MAX_NOTES_LENGTH = 500;
const MAX_SITE_LENGTH = 512;
const MAX_SUBDIRECTORY_LENGTH = 256;
const MAX_USERNAME_LENGTH = 512;
const MAX_PASSWORD_LENGTH = 100_000;
const MAX_TAGS = 50;
const MAX_TAG_LENGTH = 100;

const normalizeTags = (tags) => {
  if (!Array.isArray(tags)) throw new HttpError(400, "tags must be an array");
  const unique = [];
  for (const tag of tags) {
    if (typeof tag !== "string" || !tag.trim() || tag.length > MAX_TAG_LENGTH || tag === "NONE") {
      throw new HttpError(400, "Invalid tag");
    }
    if (!unique.includes(tag)) unique.push(tag);
  }
  if (unique.length > MAX_TAGS) throw new HttpError(400, `Cannot have more than ${MAX_TAGS} tags`);
  return unique;
};

const validateFields = ({ site, username, subdirectory, notes, favorite, encrypted }) => {
  if (typeof site !== "string" || site.length > MAX_SITE_LENGTH) {
    throw new HttpError(400, "Invalid site parameter");
  }
  if (typeof username !== "string" || username.length > MAX_USERNAME_LENGTH) {
    throw new HttpError(400, "Invalid username");
  }
  if (typeof subdirectory !== "string" || subdirectory.length > MAX_SUBDIRECTORY_LENGTH) {
    throw new HttpError(400, "Invalid subdirectory");
  }
  if (typeof notes !== "string" || notes.length > MAX_NOTES_LENGTH) {
    throw new HttpError(400, `Notes cannot exceed ${MAX_NOTES_LENGTH} characters`);
  }
  if (typeof favorite !== "boolean" || typeof encrypted !== "boolean") {
    throw new HttpError(400, "favorite and encrypted must be booleans");
  }
  // "#" separates the parts of the item key (site#subdirectory#password_id#group:...):
  // inside a site or subdirectory it would be read as a separator.
  if (site.includes("#") || subdirectory.includes("#")) {
    throw new HttpError(400, "site and subdirectory cannot contain '#'");
  }
};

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
  if (error.statusCode) return error.statusCode;
  if (error.message.includes("Unauthorized")) return 401;
  if (error.message.includes("Forbidden")) return 403;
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
    validateFields({ site, username, subdirectory, notes, favorite, encrypted });
    const uniqueTags = normalizeTags(tags);

    // A user may share only into groups that they belong to now.
    const requestedGroups = Array.isArray(sharedWith?.groups) ? sharedWith.groups : [];
    const allowedGroups = requestedGroups.length > 0 ? await getCurrentGroups(decoded) : [];
    const shareTargets = normalizeShareTargets(sharedWith, { allowedGroups });

    let passwordString;
    try {
      passwordString = serializePassword(rawPassword);
    } catch (e) {
      console.error("Failed to parse password:", e);
      return formatResponse(400, { message: "Invalid password format" });
    }
    if (passwordString.length > MAX_PASSWORD_LENGTH) {
      return formatResponse(400, { message: "Password payload is too large" });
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
          Object.entries(shareTargets.roles).map(([k, v]) => [k, { S: v }])
        ),
      },
      subdirectory: { S: subdirectory || "default" },
      last_modified: { S: lastModified },
      notes: { S: notes },
      tags: { SS: uniqueTags.length ? uniqueTags : ["NONE"] },
      favorite: { BOOL: favorite },
      version: { N: version.toString() },
      password_id: { S: passwordId },
    };

    const groups = orNone(shareTargets.groups);
    const users = orNone(shareTargets.users);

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
