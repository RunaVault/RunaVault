import { DynamoDBClient, PutItemCommand, QueryCommand, DeleteItemCommand } from "@aws-sdk/client-dynamodb";
import { verifyToken, formatResponse, parseBody, getAuthToken } from "/opt/utils.js";

const dynamoDB = new DynamoDBClient({});
const TABLE_PREFIX = process.env.TABLE_PREFIX || "RunaVault_";

const MAX_NOTES_LENGTH = 500;

const orNone = (list) => (Array.isArray(list) && list.length > 0 ? list : ["NONE"]);
const withoutNone = (list) => (list[0] === "NONE" ? [] : list);
const rolesToPlain = (rolesMap) =>
  Object.fromEntries(Object.entries(rolesMap).map(([k, v]) => [k, v.S]));
const rolesToDynamo = (roles) =>
  Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, { S: v }]));

// Owners may always edit; others need an "editor" role through one of their groups.
const canEdit = (isOwner, storedItem, userGroups) => {
  if (isOwner) return true;
  const roles = storedItem.shared_with_roles?.M || {};
  return userGroups.some((group) => roles[group]?.S === "editor");
};

const collectShareTargets = (items, attribute) =>
  items
    .filter((item) => item[attribute]?.S && item[attribute].S !== "NONE")
    .map((item) => item[attribute].S);

const getExistingSharedWith = (matchingItems) => ({
  users: collectShareTargets(matchingItems, "shared_with_users"),
  groups: collectShareTargets(matchingItems, "shared_with_groups"),
  roles: matchingItems[0].shared_with_roles?.M
    ? rolesToPlain(matchingItems[0].shared_with_roles.M)
    : {},
});

const mergeSharedWith = (sharedWith, existing) => {
  if (!sharedWith) return existing;
  return {
    users: sharedWith.users ?? existing.users,
    groups: sharedWith.groups ?? existing.groups,
    roles: sharedWith.roles ?? existing.roles,
  };
};

const nextVersion = (storedItem) =>
  storedItem.version?.N ? String(Number.parseInt(storedItem.version.N, 10) + 1) : "1";

const buildBaseItem = ({ body, ownerId, site, effectiveSubdirectory, updatedSharedWith, stored, lastModified }) => {
  const { favorite, username, password, encrypted, notes, tags } = body;
  return {
    user_id: { S: ownerId },
    username: { S: username ?? stored.username.S },
    password: { S: password ?? stored.password.S },
    encrypted: { BOOL: encrypted ?? stored.encrypted?.BOOL ?? true },
    shared_with_roles: {
      M: Object.keys(updatedSharedWith.roles).length > 0
        ? rolesToDynamo(updatedSharedWith.roles)
        : stored.shared_with_roles?.M || {},
    },
    subdirectory: { S: effectiveSubdirectory },
    last_modified: { S: lastModified },
    notes: { S: notes ?? stored.notes?.S ?? "" },
    tags: { SS: tags?.length ? tags : ["NONE"] },
    favorite: { BOOL: favorite ?? stored.favorite?.BOOL ?? false },
    version: { N: nextVersion(stored) },
    password_id: { S: stored.password_id?.S || site.split("#")[2] || "" },
  };
};

// Write one item per share target (group or user) with a conditional put.
const putShareItem = (ownerId, baseDynamoItem, site, kind, target) => {
  const compositeKey = `${site}#${kind}:${target}`;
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
      throw new Error(`An item with user_id ${ownerId} and site ${compositeKey} already exists for ${kind} ${target}`);
    }
    throw conditionError;
  });
};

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

    const body = parseBody(event.body);
    if (!body?.site) {
      return formatResponse(400, { message: "Missing site parameter" });
    }

    const { site, user_id = userId, subdirectory, sharedWith, notes } = body;

    if (!site.includes("#")) {
      return formatResponse(400, {
        message: "Invalid site format: Must include password_id (e.g., 'baseSite#password_id')",
      });
    }

    if (notes && notes.length > MAX_NOTES_LENGTH) {
      return formatResponse(400, {
        message: `Notes cannot exceed ${MAX_NOTES_LENGTH} characters`,
      });
    }

    const effectiveSubdirectory = subdirectory || "default";
    const userGroups = decoded["cognito:groups"] ? [...decoded["cognito:groups"]] : [];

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

    const matchingItems = queryResponse.Items || [];
    if (matchingItems.length === 0) {
      return formatResponse(404, { message: "Password not found" });
    }
    const stored = matchingItems[0];

    if (!canEdit(user_id === userId, stored, userGroups)) {
      return formatResponse(403, {
        message: "Permission denied: You can only edit your own secrets or those where you're an editor"
      });
    }

    const isSubdirectoryChanged = effectiveSubdirectory !== (stored.subdirectory?.S || "default");
    const updatedSharedWith = mergeSharedWith(sharedWith, getExistingSharedWith(matchingItems));
    const lastModified = new Date().toISOString();
    const baseDynamoItem = buildBaseItem({
      body, ownerId: user_id, site, effectiveSubdirectory, updatedSharedWith, stored, lastModified,
    });

    await Promise.all(
      matchingItems.map((item) =>
        dynamoDB.send(
          new DeleteItemCommand({
            TableName: `${TABLE_PREFIX}passwords`,
            Key: {
              user_id: { S: user_id },
              site: { S: item.site.S },
            },
          })
        )
      )
    );

    const groups = orNone(updatedSharedWith.groups);
    const users = orNone(updatedSharedWith.users);
    await Promise.all([
      ...groups.map((group) => putShareItem(user_id, baseDynamoItem, site, "group", group)),
      ...users.map((sharedUser) => putShareItem(user_id, baseDynamoItem, site, "user", sharedUser)),
    ]);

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
    console.error("Error updating secret:", error);
    return formatResponse(statusFromError(error), {
      message: error.message || "Internal Server Error",
    });
  }
};
