import {
  DynamoDBClient,
  QueryCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";

// Shares are keyed by the group name. When a group is deleted, its shares must go too,
// or a later group with the same name would inherit the secrets of the old one.
// delete_group removes them after it deletes the group, and create_group removes any
// that a failed delete left before it creates a group of that name. Every step can be
// repeated: an item that is already gone is no longer returned by the index.

let dynamoDB;
const getClient = () => (dynamoDB ??= new DynamoDBClient({}));
const tableName = () => `${process.env.TABLE_PREFIX || "RunaVault_"}passwords`;

// The key of a secret without its share-target suffix: "site[#subdirectory]#password_id".
const baseKeyOf = (siteKey) => siteKey.split(/#group:|#user:/)[0];

const querySecretItems = async (ownerId, baseKey) => {
  const items = [];
  let lastKey;
  do {
    const response = await getClient().send(new QueryCommand({
      TableName: tableName(),
      KeyConditionExpression: "user_id = :user_id AND begins_with(site, :site)",
      ExpressionAttributeValues: { ":user_id": { S: ownerId }, ":site": { S: baseKey } },
      ...(lastKey && { ExclusiveStartKey: lastKey }),
    }));
    items.push(...(response.Items || []));
    lastKey = response.LastEvaluatedKey;
  } while (lastKey);
  return items.filter((item) => baseKeyOf(item.site.S) === baseKey);
};

// Remove the group's role from the other items of the secret, so that the role cannot
// come back if the secret is later shared with a new group of the same name.
const removeRoleFromItems = async (groupName, items) => {
  for (const item of items) {
    if (!item.shared_with_roles?.M || !Object.hasOwn(item.shared_with_roles.M, groupName)) continue;
    await getClient().send(new UpdateItemCommand({
      TableName: tableName(),
      Key: { user_id: item.user_id, site: item.site },
      UpdateExpression: "REMOVE shared_with_roles.#group",
      ConditionExpression: "attribute_exists(site)",
      ExpressionAttributeNames: { "#group": groupName },
    })).catch((error) => {
      // The item was removed meanwhile: nothing left to clean.
      if (error.name !== "ConditionalCheckFailedException") throw error;
    });
  }
};

// Remove one group share item. When it is the last item of its secret, the owner would
// lose the secret, so it is replaced by an unshared placeholder item in one transaction.
const unshareItem = async (groupName, shareItem) => {
  const ownerId = shareItem.user_id.S;
  const baseKey = baseKeyOf(shareItem.site.S);
  const secretItems = await querySecretItems(ownerId, baseKey);
  const others = secretItems.filter((item) => item.site.S !== shareItem.site.S);

  await removeRoleFromItems(groupName, others);

  const transactItems = [{
    Delete: { TableName: tableName(), Key: { user_id: { S: ownerId }, site: { S: shareItem.site.S } } },
  }];
  if (others.length === 0) {
    const roles = { ...(shareItem.shared_with_roles?.M || {}) };
    delete roles[groupName];
    transactItems.push({
      Put: {
        TableName: tableName(),
        Item: {
          ...shareItem,
          site: { S: `${baseKey}#group:NONE` },
          shared_with_groups: { S: "NONE" },
          shared_with_roles: { M: roles },
        },
        ConditionExpression: "attribute_not_exists(site)",
      },
    });
  }
  await getClient().send(new TransactWriteItemsCommand({ TransactItems: transactItems }));
};

// Remove every share of the group. Returns the number of share items removed.
export async function removeGroupShares(groupName) {
  let removed = 0;
  let lastKey;
  do {
    const response = await getClient().send(new QueryCommand({
      TableName: tableName(),
      IndexName: "shared_with_groups-index",
      KeyConditionExpression: "shared_with_groups = :group",
      ExpressionAttributeValues: { ":group": { S: groupName } },
      ...(lastKey && { ExclusiveStartKey: lastKey }),
    }));
    for (const item of response.Items || []) {
      await unshareItem(groupName, item);
      removed += 1;
    }
    lastKey = response.LastEvaluatedKey;
  } while (lastKey);
  return removed;
}
