import { DynamoDBClient, QueryCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import {
  verifyToken, formatResponse, parseBody, getAuthToken,
  getCurrentGroups, normalizeShareTargets, rolesForGroups, HttpError,
} from "/opt/utils.js";

const dynamoDB = new DynamoDBClient({});
const TABLE_PREFIX = process.env.TABLE_PREFIX || "RunaVault_";

const MAX_NOTES_LENGTH = 500;
const MAX_SITE_LENGTH = 512;
const MAX_USERNAME_LENGTH = 512;
const MAX_PASSWORD_LENGTH = 100_000;
const MAX_TAGS = 50;
const MAX_TAG_LENGTH = 100;
const MAX_TRANSACTION_ITEMS = 100;

const orNone = (list) => (Array.isArray(list) && list.length > 0 ? list : ["NONE"]);
const withoutNone = (list) => (list[0] === "NONE" ? [] : list);
const rolesToPlain = (rolesMap) =>
  Object.fromEntries(Object.entries(rolesMap).map(([k, v]) => [k, v.S]));
const rolesToDynamo = (roles) =>
  Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, { S: v }]));

// The key of a secret without its share-target suffix: "site[#subdirectory]#password_id".
const baseKeyOf = (siteKey) => siteKey.split(/#group:|#user:/)[0];

const collectShareTargets = (items, attribute) => [
  ...new Set(
    items
      .filter((item) => item[attribute]?.S && item[attribute].S !== "NONE")
      .map((item) => item[attribute].S)
  ),
];

const getExistingSharedWith = (matchingItems) => {
  const groups = collectShareTargets(matchingItems, "shared_with_groups");
  const storedRoles = matchingItems[0].shared_with_roles?.M
    ? rolesToPlain(matchingItems[0].shared_with_roles.M)
    : {};
  return {
    users: collectShareTargets(matchingItems, "shared_with_users"),
    groups,
    // A role of a group that the secret is no longer shared with grants nothing.
    roles: rolesForGroups(storedRoles, groups),
  };
};

// Owners may always edit. Others need the "editor" role through a group that they
// belong to now and that the secret is still shared with.
const canEdit = (isOwner, existing, userGroups) => {
  if (isOwner) return true;
  return userGroups.some(
    (group) => existing.groups.includes(group) && existing.roles[group] === "editor"
  );
};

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

const optionalBoolean = (value, name) => {
  if (value !== undefined && typeof value !== "boolean") {
    throw new HttpError(400, `${name} must be a boolean`);
  }
  return value;
};

// Check every field before anything is written.
const validateBody = (body) => {
  const { site, user_id, username, password, notes, tags, encrypted, favorite } = body;
  if (typeof site !== "string" || site.length > MAX_SITE_LENGTH) {
    throw new HttpError(400, "Invalid site parameter");
  }
  if (!site.includes("#")) {
    throw new HttpError(400, "Invalid site format: Must include password_id (e.g., 'baseSite#password_id')");
  }
  if (user_id !== undefined && typeof user_id !== "string") {
    throw new HttpError(400, "Invalid user_id parameter");
  }
  if (notes !== undefined && notes !== null && (typeof notes !== "string" || notes.length > MAX_NOTES_LENGTH)) {
    throw new HttpError(400, `Notes cannot exceed ${MAX_NOTES_LENGTH} characters`);
  }
  if (username !== undefined && username !== null
      && (typeof username !== "string" || username.length > MAX_USERNAME_LENGTH)) {
    throw new HttpError(400, "Invalid username");
  }
  if (password !== undefined && password !== null
      && (typeof password !== "string" || password.length > MAX_PASSWORD_LENGTH)) {
    throw new HttpError(400, "Invalid password");
  }
  optionalBoolean(encrypted, "encrypted");
  optionalBoolean(favorite, "favorite");
  return {
    tags: tags === undefined || tags === null ? undefined : normalizeTags(tags),
  };
};

const nextVersion = (storedItem) =>
  storedItem.version?.N ? String(Number.parseInt(storedItem.version.N, 10) + 1) : "1";

const buildBaseItem = ({ body, tags, favorite, ownerId, site, effectiveSubdirectory, roles, stored, lastModified }) => {
  const { username, password, encrypted, notes } = body;
  return {
    user_id: { S: ownerId },
    username: { S: username ?? stored.username.S },
    password: { S: password ?? stored.password.S },
    encrypted: { BOOL: encrypted ?? stored.encrypted?.BOOL ?? true },
    shared_with_roles: { M: rolesToDynamo(roles) },
    subdirectory: { S: effectiveSubdirectory },
    last_modified: { S: lastModified },
    notes: { S: notes ?? stored.notes?.S ?? "" },
    tags: { SS: tags ? orNone(tags) : stored.tags?.SS || ["NONE"] },
    favorite: { BOOL: favorite },
    version: { N: nextVersion(stored) },
    password_id: { S: stored.password_id?.S || site.split("#")[2] || "" },
  };
};

// The condition that the item is still as it was read: it exists and has the same
// version. A concurrent edit raises the version, so this transaction is cancelled and
// cannot overwrite that edit with values read before it.
const unchangedSince = (storedItem) => (storedItem.version?.N
  ? {
    ConditionExpression: "attribute_exists(site) AND #version = :version",
    ExpressionAttributeNames: { "#version": "version" },
    ExpressionAttributeValues: { ":version": { N: storedItem.version.N } },
  }
  : {
    ConditionExpression: "attribute_exists(site) AND attribute_not_exists(#version)",
    ExpressionAttributeNames: { "#version": "version" },
  });

// One transaction: put an item for each share target (replacing an item that exists,
// creating one that does not) and delete the items of targets that were removed. A
// failure writes nothing, so a failed edit can never lose the secret.
const buildTransaction = ({ ownerId, site, baseDynamoItem, groups, users, matchingItems }) => {
  const table = `${TABLE_PREFIX}passwords`;
  const oldItems = new Map(matchingItems.map((item) => [item.site.S, item]));
  const newItems = [
    ...groups.map((group) => ({ kind: "group", target: group })),
    ...users.map((user) => ({ kind: "user", target: user })),
  ].map(({ kind, target }) => ({
    ...baseDynamoItem,
    site: { S: `${site}#${kind}:${target}` },
    shared_with_groups: { S: kind === "group" ? target : "NONE" },
    shared_with_users: { S: kind === "user" ? target : "NONE" },
  }));
  const newKeys = new Set(newItems.map((item) => item.site.S));

  const puts = newItems.map((item) => ({
    Put: {
      TableName: table,
      Item: item,
      ...(oldItems.has(item.site.S)
        ? unchangedSince(oldItems.get(item.site.S))
        : { ConditionExpression: "attribute_not_exists(user_id) AND attribute_not_exists(site)" }),
    },
  }));
  const deletes = [...oldItems.entries()]
    .filter(([key]) => !newKeys.has(key))
    .map(([key, item]) => ({
      Delete: {
        TableName: table,
        Key: { user_id: { S: ownerId }, site: { S: key } },
        ...unchangedSince(item),
      },
    }));
  return [...puts, ...deletes];
};

// Why DynamoDB cancelled the transaction: a failed condition or a conflict with
// another transaction means the secret changed meanwhile; throttling is not that.
const cancellationCodes = (error) =>
  (error.CancellationReasons || []).map((reason) => reason?.Code).filter((code) => code && code !== "None");

const CONCURRENT_CHANGE = new Set(["ConditionalCheckFailed", "TransactionConflict"]);
const THROTTLED = new Set(["ThrottlingError", "ProvisionedThroughputExceeded", "RequestLimitExceeded"]);

const statusFromError = (error) => {
  if (error.statusCode) return error.statusCode;
  if (error.name === "TransactionCanceledException") {
    const codes = cancellationCodes(error);
    if (codes.some((code) => CONCURRENT_CHANGE.has(code))) return 409;
    if (codes.some((code) => THROTTLED.has(code))) return 429;
    return 500;
  }
  if (error.message.includes("Unauthorized")) return 401;
  if (error.message.includes("Forbidden")) return 403;
  if (error.message.includes("not found")) return 404;
  return 500;
};

const messageFromError = (error, statusCode) => {
  if (error.name === "TransactionCanceledException") {
    if (statusCode === 409) return "The secret was changed by another request. Reload it and try again";
    if (statusCode === 429) return "Too many requests. Try again in a moment";
    return "Internal Server Error";
  }
  return error.message || "Internal Server Error";
};

export const handler = async (event) => {
  try {
    const token = getAuthToken(event);
    const decoded = await verifyToken(token);
    const userId = decoded.sub;

    const body = parseBody(event.body);
    if (!body?.site) {
      return formatResponse(400, { message: "Missing site parameter" });
    }
    const { tags } = validateBody(body);

    const { site, user_id = userId, subdirectory, sharedWith } = body;
    const isOwner = user_id === userId;
    const effectiveSubdirectory = subdirectory || "default";

    const queryResponse = await dynamoDB.send(
      new QueryCommand({
        TableName: `${TABLE_PREFIX}passwords`,
        KeyConditionExpression: "user_id = :user_id AND begins_with(site, :site)",
        ExpressionAttributeValues: {
          ":user_id": { S: user_id },
          ":site": { S: site },
        },
      })
    );

    // begins_with also returns other secrets whose key starts with this one: keep only
    // the items of exactly the secret that was named.
    const matchingItems = (queryResponse.Items || []).filter((item) => baseKeyOf(item.site.S) === site);
    if (matchingItems.length === 0) {
      return formatResponse(404, { message: "Password not found" });
    }
    const stored = matchingItems[0];
    const existing = getExistingSharedWith(matchingItems);

    const changesSharing = isOwner && sharedWith !== undefined && sharedWith !== null;
    const userGroups = !isOwner || changesSharing ? await getCurrentGroups(decoded) : [];

    if (!canEdit(isOwner, existing, userGroups)) {
      return formatResponse(403, {
        message: "Permission denied: You can only edit your own secrets or those where you're an editor"
      });
    }

    // Only the owner may change who the secret is shared with, the roles, and the
    // favorite flag. An editor's request keeps the stored values.
    const updatedSharedWith = changesSharing
      ? normalizeShareTargets(
        {
          users: sharedWith.users ?? existing.users,
          groups: sharedWith.groups ?? existing.groups,
          roles: sharedWith.roles ?? existing.roles,
        },
        { allowedGroups: userGroups, existingGroups: existing.groups }
      )
      : existing;
    const favorite = isOwner
      ? body.favorite ?? stored.favorite?.BOOL ?? false
      : stored.favorite?.BOOL ?? false;

    const isSubdirectoryChanged = effectiveSubdirectory !== (stored.subdirectory?.S || "default");
    const lastModified = new Date().toISOString();
    const baseDynamoItem = buildBaseItem({
      body, tags, favorite, ownerId: user_id, site, effectiveSubdirectory,
      roles: updatedSharedWith.roles, stored, lastModified,
    });

    const groups = orNone(updatedSharedWith.groups);
    const users = orNone(updatedSharedWith.users);
    const transactItems = buildTransaction({
      ownerId: user_id, site, baseDynamoItem, groups, users, matchingItems,
    });
    if (transactItems.length > MAX_TRANSACTION_ITEMS) {
      return formatResponse(400, { message: "Too many share targets to update in one request" });
    }
    await dynamoDB.send(new TransactWriteItemsCommand({ TransactItems: transactItems }));

    return formatResponse(200, {
      message: isSubdirectoryChanged
        ? "Password updated successfully and moved to new subdirectory"
        : "Password updated successfully",
      secret: {
        site: site,
        subdirectory: baseDynamoItem.subdirectory.S,
        favorite: baseDynamoItem.favorite.BOOL,
        username: baseDynamoItem.username.S,
        password: baseDynamoItem.password.S,
        encrypted: baseDynamoItem.encrypted.BOOL,
        sharedWith: {
          users: withoutNone(users),
          groups: withoutNone(groups),
          roles: updatedSharedWith.roles,
        },
        notes: baseDynamoItem.notes.S,
        tags: baseDynamoItem.tags.SS.filter((tag) => tag !== "NONE"),
        last_modified: lastModified,
        version: Number.parseInt(baseDynamoItem.version.N, 10),
        password_id: baseDynamoItem.password_id.S,
      },
    });
  } catch (error) {
    console.error("Error updating secret:", error.name, error.message, cancellationCodes(error));
    const statusCode = statusFromError(error);
    return formatResponse(statusCode, { message: messageFromError(error, statusCode) });
  }
};
