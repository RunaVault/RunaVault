import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBClient, QueryCommand, TransactWriteItemsCommand, UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';

process.env.TABLE_PREFIX = 'Test_';

const ddbMock = mockClient(DynamoDBClient);

let removeGroupShares;

beforeAll(async () => {
  ({ removeGroupShares } = await import('../layers/nodejs/groupShares.js'));
});

const OWNER_QUERY = { KeyConditionExpression: 'user_id = :user_id AND begins_with(site, :site)' };
const GROUP_INDEX = { IndexName: 'shared_with_groups-index' };

const item = (owner, site, { group = 'NONE', user = 'NONE', roles = {} } = {}) => ({
  user_id: { S: owner },
  site: { S: site },
  shared_with_groups: { S: group },
  shared_with_users: { S: user },
  shared_with_roles: { M: Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, { S: v }])) },
  username: { S: 'alice' },
  password: { S: '{"encryptedPassword":"x"}' },
});

describe('removeGroupShares', () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(TransactWriteItemsCommand).resolves({});
    ddbMock.on(UpdateItemCommand).resolves({});
  });

  test('returns 0 when the group has no shares', async () => {
    expect(await removeGroupShares('TestGroup')).toBe(0);
    expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input).toMatchObject({
      TableName: 'Test_passwords',
      IndexName: 'shared_with_groups-index',
      ExpressionAttributeValues: { ':group': { S: 'TestGroup' } },
    });
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  test('deletes the share item and removes the group role from the other items', async () => {
    const roles = { TestGroup: 'editor', Other: 'viewer' };
    const share = item('owner1', 'gmail#pw1#group:TestGroup', { group: 'TestGroup', roles });
    const sibling = item('owner1', 'gmail#pw1#group:Other', { group: 'Other', roles });
    const userShare = item('owner1', 'gmail#pw1#user:bob', { user: 'bob', roles: { Other: 'viewer' } });
    ddbMock.on(QueryCommand, GROUP_INDEX).resolves({ Items: [share] });
    // gmail#pw10 starts with gmail#pw1 but is another secret: it must not be touched.
    ddbMock.on(QueryCommand, OWNER_QUERY).resolves({
      Items: [share, sibling, userShare, item('owner1', 'gmail#pw10#group:TestGroup', { group: 'TestGroup', roles })],
    });

    expect(await removeGroupShares('TestGroup')).toBe(1);

    const updates = ddbMock.commandCalls(UpdateItemCommand).map((call) => call.args[0].input);
    expect(updates).toEqual([{
      TableName: 'Test_passwords',
      Key: { user_id: { S: 'owner1' }, site: { S: 'gmail#pw1#group:Other' } },
      UpdateExpression: 'REMOVE shared_with_roles.#group',
      ConditionExpression: 'attribute_exists(site)',
      ExpressionAttributeNames: { '#group': 'TestGroup' },
    }]);
    const transaction = ddbMock.commandCalls(TransactWriteItemsCommand)[0].args[0].input.TransactItems;
    expect(transaction).toEqual([
      { Delete: { TableName: 'Test_passwords', Key: { user_id: { S: 'owner1' }, site: { S: 'gmail#pw1#group:TestGroup' } } } },
    ]);
  });

  test('ignores an item that was removed while its role was being cleaned', async () => {
    const roles = { TestGroup: 'editor' };
    const share = item('owner1', 'a#pw1#group:TestGroup', { group: 'TestGroup', roles });
    ddbMock.on(QueryCommand, GROUP_INDEX).resolves({ Items: [share] });
    ddbMock.on(QueryCommand, OWNER_QUERY).resolves({
      Items: [share, item('owner1', 'a#pw1#user:bob', { user: 'bob', roles })],
    });
    ddbMock.on(UpdateItemCommand).rejects(
      Object.assign(new Error('gone'), { name: 'ConditionalCheckFailedException' })
    );

    expect(await removeGroupShares('TestGroup')).toBe(1);
  });

  test('fails when cleaning a role fails for another reason', async () => {
    const roles = { TestGroup: 'editor' };
    const share = item('owner1', 'a#pw1#group:TestGroup', { group: 'TestGroup', roles });
    ddbMock.on(QueryCommand, GROUP_INDEX).resolves({ Items: [share] });
    ddbMock.on(QueryCommand, OWNER_QUERY).resolves({
      Items: [share, item('owner1', 'a#pw1#user:bob', { user: 'bob', roles })],
    });
    ddbMock.on(UpdateItemCommand).rejects(new Error('DynamoDB error'));

    await expect(removeGroupShares('TestGroup')).rejects.toThrow('DynamoDB error');
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  test('keeps the secret of its owner when the share was its last item', async () => {
    const share = item('owner1', 'gmail#pw1#group:TestGroup', { group: 'TestGroup', roles: { TestGroup: 'editor' } });
    ddbMock.on(QueryCommand, GROUP_INDEX).resolves({ Items: [share] });
    ddbMock.on(QueryCommand, OWNER_QUERY).resolves({ Items: [share] });

    await removeGroupShares('TestGroup');

    const transaction = ddbMock.commandCalls(TransactWriteItemsCommand)[0].args[0].input.TransactItems;
    expect(transaction).toHaveLength(2);
    expect(transaction[1].Put.Item).toMatchObject({
      user_id: { S: 'owner1' },
      site: { S: 'gmail#pw1#group:NONE' },
      shared_with_groups: { S: 'NONE' },
      shared_with_roles: { M: {} },
    });
    expect(transaction[1].Put.ConditionExpression).toBe('attribute_not_exists(site)');
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  test('follows the pages of the group index and of the secret items', async () => {
    const first = item('owner1', 'a#pw1#group:TestGroup', { group: 'TestGroup' });
    const second = item('owner2', 'b#pw2#group:TestGroup', { group: 'TestGroup' });
    ddbMock.on(QueryCommand, GROUP_INDEX)
      .resolvesOnce({ Items: [first], LastEvaluatedKey: { site: { S: 'a#pw1#group:TestGroup' } } })
      .resolvesOnce({ Items: [second] });
    ddbMock.on(QueryCommand, OWNER_QUERY)
      .resolvesOnce({ Items: [first], LastEvaluatedKey: { site: { S: 'a#pw1#group:TestGroup' } } })
      .resolves({ Items: [] });

    expect(await removeGroupShares('TestGroup')).toBe(2);

    const indexCalls = ddbMock.commandCalls(QueryCommand, GROUP_INDEX);
    expect(indexCalls[1].args[0].input.ExclusiveStartKey).toEqual({ site: { S: 'a#pw1#group:TestGroup' } });
    const ownerCalls = ddbMock.commandCalls(QueryCommand, OWNER_QUERY);
    expect(ownerCalls[1].args[0].input.ExclusiveStartKey).toEqual({ site: { S: 'a#pw1#group:TestGroup' } });
  });
});
