import { DynamoDBClient, QueryCommand, PutItemCommand, DeleteItemCommand } from "@aws-sdk/client-dynamodb";
import {
  verifyToken, formatResponse, parseBody, getAuthToken,
  getCurrentGroups, normalizeShareTargets, rolesForGroups, MAX_SHARE_TARGETS,
} from "/opt/utils.js";

const dynamoDB = new DynamoDBClient({});
const TABLE_PREFIX = process.env.TABLE_PREFIX || "RunaVault_";

const rolesToDynamo = (roles) =>
  Object.fromEntries(Object.entries(roles || {}).map(([k, v]) => [k, { S: v }]));
const rolesToPlain = (rolesMap) =>
  Object.fromEntries(Object.entries(rolesMap).map(([k, v]) => [k, v.S]));
const withoutNone = (list) => (list[0] === "NONE" ? [] : list);

// password_id attribute, else the second-to-last site segment, else the whole site.
const resolvePasswordId = (item) => {
  const siteValue = item.site?.S || "";
  const parts = siteValue.split('#');
  return item.password_id?.S || (parts.length >= 3 ? parts.at(-2) : "") || siteValue;
};

const groupByPasswordId = (items) =>
  items.reduce((grouped, item) => {
    const passwordId = resolvePasswordId(item);
    (grouped[passwordId] ??= []).push(item);
    return grouped;
  }, {});

const resolveBaseCompositeKey = (site, passwordId) => {
  const siteParts = site.split('#');
  return siteParts.length >= 3
    ? siteParts.slice(0, -1).join('#')
    : `${siteParts[0]}#${passwordId}`;
};

const collectShareTargets = (items, attribute) => {
  const targets = new Set();
  items.forEach(item => {
    if (item[attribute]?.S && item[attribute].S !== "NONE") {
      targets.add(item[attribute].S);
    }
  });
  return targets;
};

// "NONE" is a placeholder row; drop it when real targets exist.
const shareTargetsOrNone = (targets) => {
  const unique = [...new Set(targets)];
  if (unique.length === 0) return ["NONE"];
  return unique.length > 1 ? unique.filter(target => target !== "NONE") : unique;
};

const buildBaseItem = (userId, baseItem, passwordId, roles, lastModified) => ({
  user_id: { S: userId },
  username: { S: baseItem.username.S },
  password: { S: baseItem.password.S },
  encrypted: { BOOL: baseItem.encrypted?.BOOL ?? true },
  shared_with_roles: { M: rolesToDynamo(roles) },
  subdirectory: { S: baseItem.subdirectory?.S || "default" },
  last_modified: { S: lastModified },
  notes: { S: baseItem.notes?.S ?? "" },
  tags: { SS: baseItem.tags?.SS || ["NONE"] },
  favorite: { BOOL: baseItem.favorite?.BOOL ?? false },
  version: { N: (Number.parseInt(baseItem.version?.N || "1", 10) + 1).toString() },
  password_id: { S: passwordId },
});

const deleteItems = async (userId, items) => {
  try {
    await Promise.all(items.map(item =>
      dynamoDB.send(
        new DeleteItemCommand({
          TableName: `${TABLE_PREFIX}passwords`,
          Key: {
            user_id: { S: userId },
            site: { S: item.site.S },
          },
        })
      )
    ));
  } catch (error) {
    console.warn("Failed to delete existing items. This is normal if your IAM policy is not yet updated:", error.message);
  }
};

// New share items must not overwrite an existing record; known items are replaced.
const putShareItem = ({ baseDynamoItem, baseCompositeKey, existingItemIds }, kind, target) => {
  const compositeKey = `${baseCompositeKey}#${kind}:${target}`;
  const putCommand = new PutItemCommand({
    TableName: `${TABLE_PREFIX}passwords`,
    Item: {
      ...baseDynamoItem,
      site: { S: compositeKey },
      shared_with_groups: { S: kind === "group" ? target : "NONE" },
      shared_with_users: { S: kind === "user" ? target : "NONE" },
    },
    ...(existingItemIds.has(compositeKey) ? {} : {
      ConditionExpression: "attribute_not_exists(user_id) AND attribute_not_exists(site)"
    }),
  });

  return dynamoDB.send(putCommand).catch(err => {
    if (err.name === "ConditionalCheckFailedException") {
      console.log("Record already exists, skipping for site:", baseCompositeKey.split('#')[0]);
      return;
    }
    console.error(`Error creating ${kind} item for site:`, baseCompositeKey.split('#')[0], err.message);
    throw err;
  });
};

// The targets and roles of one secret after the share: the stored ones plus the new.
// A stored role counts only for a group that the secret is shared with now: a role
// left from a group that was unshared or deleted must not pass to a new group of the
// same name. A newly added group gets only the role that the request gives it.
const planShare = (items, sharedWith) => {
  const storedGroups = [...collectShareTargets(items, "shared_with_groups")];
  const groups = shareTargetsOrNone([...storedGroups, ...sharedWith.groups]);
  const users = shareTargetsOrNone([...collectShareTargets(items, "shared_with_users"), ...sharedWith.users]);
  const storedRoles = items[0].shared_with_roles?.M ? rolesToPlain(items[0].shared_with_roles.M) : {};
  const roles = rolesForGroups(
    { ...rolesForGroups(storedRoles, storedGroups), ...sharedWith.roles },
    groups
  );
  return { groups, users, roles };
};

const targetCount = ({ groups, users }) => withoutNone(groups).length + withoutNone(users).length;

const sharePassword = async ({ userId, passwordId, items, plan, lastModified }) => {
  const baseItem = items[0];
  const { groups, users, roles } = plan;

  const context = {
    baseCompositeKey: resolveBaseCompositeKey(baseItem.site.S, passwordId),
    existingItemIds: new Set(items.map(item => item.site.S)),
    baseDynamoItem: buildBaseItem(userId, baseItem, passwordId, roles, lastModified),
  };

  await deleteItems(userId, items);
  await Promise.all([
    ...groups.map(group => putShareItem(context, "group", group)),
    ...users.map(user => putShareItem(context, "user", user)),
  ]);

  const { baseDynamoItem } = context;
  return {
    site: baseItem.site.S.split('#')[0],
    subdirectory: baseDynamoItem.subdirectory.S,
    favorite: baseDynamoItem.favorite.BOOL,
    username: baseDynamoItem.username.S,
    password: baseDynamoItem.password.S,
    encrypted: baseDynamoItem.encrypted.BOOL,
    sharedWith: {
      users: withoutNone(users),
      groups: withoutNone(groups),
      roles: rolesToPlain(baseDynamoItem.shared_with_roles.M)
    },
    notes: baseDynamoItem.notes.S,
    tags: baseDynamoItem.tags.SS.filter(tag => tag !== "NONE"),
    last_modified: lastModified,
    version: Number.parseInt(baseDynamoItem.version.N, 10)
  };
};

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

    const body = parseBody(event.body);
    if (!body?.subdirectory) {
      return formatResponse(400, { message: "Missing subdirectory parameter" });
    }

    const { subdirectory, sharedWith } = body;
    const effectiveSubdirectory = subdirectory === "default" ? "" : subdirectory;

    if (!sharedWith || typeof sharedWith !== 'object') {
      return formatResponse(400, { message: "Invalid or missing 'sharedWith' parameter" });
    }

    // A user may share only into groups that they belong to now (normalizeShareTargets
    // also bounds the number of targets and checks the roles).
    const requestedGroups = Array.isArray(sharedWith.groups) ? sharedWith.groups : [];
    const allowedGroups = requestedGroups.length > 0 ? await getCurrentGroups(decoded) : [];
    const validatedSharedWith = normalizeShareTargets(sharedWith, { allowedGroups });
    if (validatedSharedWith.users.length === 0 && validatedSharedWith.groups.length === 0) {
      return formatResponse(400, { message: "At least one user or group must be specified for sharing" });
    }

    console.log('Sharing directory with users:', validatedSharedWith.users.length, 'groups:', validatedSharedWith.groups.length);

    const queryResponse = await dynamoDB.send(new QueryCommand({
      TableName: `${TABLE_PREFIX}passwords`,
      KeyConditionExpression: "user_id = :user_id",
      ExpressionAttributeValues: {
        ":user_id": { S: userId }
      }
    }));

    const directoryItems = (queryResponse.Items || []).filter(item =>
      (item.subdirectory?.S || "default") === effectiveSubdirectory
    );

    if (directoryItems.length === 0) {
      return formatResponse(404, { message: "No secrets found in the specified directory" });
    }

    // Check every secret before writing any: a secret with more targets than the limit
    // could no longer be edited (edit_secret writes all of its items in one transaction).
    const secrets = Object.entries(groupByPasswordId(directoryItems)).map(([passwordId, items]) => ({
      passwordId, items, plan: planShare(items, validatedSharedWith),
    }));
    if (secrets.some(({ plan }) => targetCount(plan) > MAX_SHARE_TARGETS)) {
      return formatResponse(400, {
        message: `A secret cannot be shared with more than ${MAX_SHARE_TARGETS} users and groups`,
      });
    }

    // One secret at a time, so that a large directory does not send all of its writes
    // to the table at once.
    const lastModified = new Date().toISOString();
    const updatedSecrets = [];
    for (const secret of secrets) {
      updatedSecrets.push(await sharePassword({ userId, ...secret, lastModified }));
    }

    console.log('Directory sharing completed successfully. Total secrets processed:', updatedSecrets.length);

    return formatResponse(200, {
      message: "Directory shared successfully",
      secrets: updatedSecrets
    });

  } catch (error) {
    console.error("Error in share_directory:", error.message);
    return formatResponse(statusFromError(error), {
      message: error.message || "Internal Server Error"
    });
  }
};
