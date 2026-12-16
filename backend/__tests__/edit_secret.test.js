import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient, QueryCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';

process.env.TABLE_PREFIX = 'Test_';

jest.mock('/opt/utils.js', () => ({
  __esModule: true,
  getAuthToken: jest.fn((event) => event.headers?.Authorization?.replace('Bearer ', '') || ''),
  verifyToken: jest.fn((token) => token ? {
    sub: 'owner-id',
    'cognito:groups': ['team'],
    username: 'owner'
  } : Promise.reject(new Error('Unauthorized'))),
  parseBody: jest.fn((body) => JSON.parse(body)),
  formatResponse: jest.fn((status, body) => ({ statusCode: status, body: JSON.stringify(body) })),
  getCurrentGroups: jest.fn(async (decoded) => decoded?.['cognito:groups'] || []),
  ...(({ normalizeShareTargets, rolesForGroups, HttpError }) => ({ normalizeShareTargets, rolesForGroups, HttpError }))(
    jest.requireActual('../layers/nodejs/utils.js')
  )
}), { virtual: true });

const ddbMock = mockClient(DynamoDBClient);

let handler;
let utils;

beforeAll(async () => {
  console.error = jest.fn();
  utils = await import('/opt/utils.js');
  handler = (await import('../edit_secret/index.js')).handler;
});

const OWNER = 'owner-id';
const SITE = 'gmail#pw1';

// One stored item of a secret, for one share target.
const item = ({ site = SITE, group = 'NONE', user = 'NONE', roles = {}, extra = {} } = {}) => ({
  user_id: { S: OWNER },
  site: { S: `${site}#${group !== 'NONE' ? `group:${group}` : `user:${user}`}` },
  username: { S: 'alice' },
  password: { S: '{"encryptedPassword":"old"}' },
  encrypted: { BOOL: true },
  shared_with_groups: { S: group },
  shared_with_users: { S: user },
  shared_with_roles: { M: Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, { S: v }])) },
  subdirectory: { S: 'default' },
  notes: { S: 'note' },
  tags: { SS: ['NONE'] },
  favorite: { BOOL: true },
  version: { N: '3' },
  password_id: { S: site.split('#').at(-1) },
  ...extra,
});

// A secret shared with group "team" as editor, plus its unshared-user placeholder.
const sharedSecret = (roles = { team: 'editor' }) => [
  item({ group: 'team', roles }),
  item({ user: 'NONE', roles }),
];

const editEvent = (body) => ({
  headers: { Authorization: 'Bearer token' },
  body: JSON.stringify({ site: SITE, ...body }),
});

const asEditor = (groups = ['team']) =>
  utils.verifyToken.mockResolvedValueOnce({ sub: 'editor-id', username: 'editor', 'cognito:groups': groups });

const transactItems = () => ddbMock.commandCalls(TransactWriteItemsCommand)[0].args[0].input.TransactItems;
const puts = () => transactItems().filter((op) => op.Put).map((op) => op.Put);
const deletes = () => transactItems().filter((op) => op.Delete).map((op) => op.Delete.Key.site.S);

describe('edit_secret Lambda', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    ddbMock.reset();
    ddbMock.on(QueryCommand).resolves({ Items: sharedSecret() });
    ddbMock.on(TransactWriteItemsCommand).resolves({});
  });

  describe('owner', () => {
    test('updates the secret in one transaction', async () => {
      const result = await handler(editEvent({ username: 'bob', password: '{"encryptedPassword":"new"}', notes: 'n' }));

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.message).toBe('Password updated successfully');
      expect(body.secret).toMatchObject({
        site: SITE, username: 'bob', notes: 'n', version: 4, password_id: 'pw1', favorite: true,
        sharedWith: { users: [], groups: ['team'], roles: { team: 'editor' } },
      });
      expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(1);
      // Both items exist already: they are replaced, only if still at the version read.
      expect(puts().map((put) => put.Item.site.S)).toEqual([`${SITE}#group:team`, `${SITE}#user:NONE`]);
      for (const put of puts()) {
        expect(put).toMatchObject({
          ConditionExpression: 'attribute_exists(site) AND #version = :version',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':version': { N: '3' } },
        });
      }
      expect(deletes()).toEqual([]);
    });

    test('reports a move to another subdirectory', async () => {
      const result = await handler(editEvent({ subdirectory: 'work' }));

      expect(JSON.parse(result.body).message).toBe('Password updated successfully and moved to new subdirectory');
      expect(puts()[0].Item.subdirectory.S).toBe('work');
    });

    test('adds and removes share targets: new items are created, removed ones deleted', async () => {
      const result = await handler(editEvent({ sharedWith: { users: ['user2'], groups: [], roles: {} } }));

      expect(result.statusCode).toBe(200);
      const byKey = Object.fromEntries(puts().map((put) => [put.Item.site.S, put]));
      expect(byKey[`${SITE}#user:user2`].ConditionExpression)
        .toBe('attribute_not_exists(user_id) AND attribute_not_exists(site)');
      expect(byKey[`${SITE}#group:NONE`]).toBeDefined();
      expect(deletes()).toEqual([`${SITE}#group:team`, `${SITE}#user:NONE`]);
    });

    test('removing a group removes its role, even when the client still sends it', async () => {
      await handler(editEvent({ sharedWith: { users: [], groups: [], roles: { team: 'editor' } } }));

      expect(puts()[0].Item.shared_with_roles.M).toEqual({});
    });

    test('may set the favorite flag', async () => {
      const result = await handler(editEvent({ favorite: false }));

      expect(JSON.parse(result.body).secret.favorite).toBe(false);
    });

    test('may not share into a group they do not belong to', async () => {
      const result = await handler(editEvent({ sharedWith: { groups: ['team', 'Admin'] } }));

      expect(result.statusCode).toBe(403);
      expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    });

    test('may keep a group they have left that the secret is already shared with', async () => {
      utils.getCurrentGroups.mockResolvedValueOnce([]);

      const result = await handler(editEvent({ sharedWith: { users: ['user2'], groups: ['team'], roles: { team: 'viewer' } } }));

      expect(result.statusCode).toBe(200);
      expect(puts()[0].Item.shared_with_roles.M).toEqual({ team: { S: 'viewer' } });
    });

    test('does not ask Cognito for groups when only the favorite flag changes', async () => {
      await handler(editEvent({ favorite: false }));

      expect(utils.getCurrentGroups).not.toHaveBeenCalled();
    });

    test('may not exceed 50 share targets', async () => {
      const users = Array.from({ length: 51 }, (_, i) => `user-${i}`);

      const result = await handler(editEvent({ sharedWith: { users } }));

      expect(result.statusCode).toBe(400);
      expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    });
  });

  describe('editor', () => {
    test('may edit the content of a secret shared with their group as editor', async () => {
      asEditor();

      const result = await handler(editEvent({ user_id: OWNER, username: 'bob' }));

      expect(result.statusCode).toBe(200);
      expect(puts()[0].Item.user_id.S).toBe(OWNER);
      expect(puts()[0].Item.username.S).toBe('bob');
    });

    test('may not change the sharing, the roles or the favorite flag', async () => {
      asEditor();

      const result = await handler(editEvent({
        user_id: OWNER,
        favorite: false,
        sharedWith: { users: ['attacker'], groups: ['team', 'other'], roles: { team: 'editor', other: 'editor' } },
      }));

      expect(result.statusCode).toBe(200);
      expect(puts().map((put) => put.Item.site.S)).toEqual([`${SITE}#group:team`, `${SITE}#user:NONE`]);
      expect(puts()[0].Item.shared_with_roles.M).toEqual({ team: { S: 'editor' } });
      expect(puts()[0].Item.favorite.BOOL).toBe(true);
      expect(deletes()).toEqual([]);
    });

    test('a viewer gets 403', async () => {
      asEditor();
      ddbMock.on(QueryCommand).resolves({ Items: sharedSecret({ team: 'viewer' }) });

      const result = await handler(editEvent({ user_id: OWNER, username: 'bob' }));

      expect(result.statusCode).toBe(403);
      expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    });

    test('a group that was unshared keeps no editor role (stale role entry)', async () => {
      asEditor();
      // The roles map still says "team: editor", but no item is shared with team any more.
      ddbMock.on(QueryCommand).resolves({ Items: [item({ user: 'NONE', roles: { team: 'editor' } })] });

      const result = await handler(editEvent({ user_id: OWNER, sharedWith: { groups: ['team'] } }));

      expect(result.statusCode).toBe(403);
      expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    });

    test('a member removed from the group loses the editor role at once', async () => {
      asEditor(['team']);
      utils.getCurrentGroups.mockResolvedValueOnce([]);

      const result = await handler(editEvent({ user_id: OWNER, username: 'bob' }));

      expect(result.statusCode).toBe(403);
    });

    test("cannot reach the owner's other secrets through a key prefix", async () => {
      asEditor();
      // The editor sends the prefix "gmail#": the query also returns another secret of
      // the owner that was never shared with them.
      ddbMock.on(QueryCommand).resolves({
        Items: [...sharedSecret(), item({ site: 'gmail#work#pw2', user: 'NONE' })],
      });

      const result = await handler(editEvent({ user_id: OWNER, site: 'gmail#' }));

      expect(result.statusCode).toBe(404);
      expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    });
  });

  test('edits only the items of the exact secret named', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [...sharedSecret(), item({ site: `${SITE}0`, user: 'NONE' })],
    });

    await handler(editEvent({ username: 'bob' }));

    expect(puts().map((put) => put.Item.site.S)).toEqual([`${SITE}#group:team`, `${SITE}#user:NONE`]);
    expect(deletes()).toEqual([]);
  });

  const cancelledBy = (...codes) => Object.assign(new Error('Transaction cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

  test('returns 409 when another request changed the secret meanwhile', async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects(cancelledBy('None', 'ConditionalCheckFailed'));

    const result = await handler(editEvent({ username: 'bob' }));

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body).message).toBe('The secret was changed by another request. Reload it and try again');
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(1);
  });

  test('returns 409 on a conflict with another transaction', async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects(cancelledBy('TransactionConflict', 'None'));

    expect((await handler(editEvent({ username: 'bob' }))).statusCode).toBe(409);
  });

  test('returns 429, not 409, when the transaction was throttled', async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects(cancelledBy('ThrottlingError', 'None'));

    const result = await handler(editEvent({ username: 'bob' }));

    expect(result.statusCode).toBe(429);
    expect(JSON.parse(result.body).message).toBe('Too many requests. Try again in a moment');
  });

  test('returns 500 for a cancellation with another reason', async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects(cancelledBy('ValidationError'));

    const result = await handler(editEvent({ username: 'bob' }));

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).message).toBe('Internal Server Error');
  });

  test('deletes a removed target only if it is still at the version read', async () => {
    await handler(editEvent({ sharedWith: { users: ['user2'], groups: [], roles: {} } }));

    const deleteOps = transactItems().filter((op) => op.Delete).map((op) => op.Delete);
    expect(deleteOps.length).toBeGreaterThan(0);
    for (const op of deleteOps) {
      expect(op).toMatchObject({
        ConditionExpression: 'attribute_exists(site) AND #version = :version',
        ExpressionAttributeValues: { ':version': { N: '3' } },
      });
    }
  });

  test('requires an item stored without a version to still have none', async () => {
    const { version, ...noVersion } = item({ user: 'NONE' });
    ddbMock.on(QueryCommand).resolves({ Items: [noVersion] });

    await handler(editEvent({ username: 'bob' }));

    const stored = puts().find((put) => put.Item.site.S === `${SITE}#user:NONE`);
    expect(stored).toMatchObject({
      ConditionExpression: 'attribute_exists(site) AND attribute_not_exists(#version)',
      ExpressionAttributeNames: { '#version': 'version' },
    });
    expect(stored.ExpressionAttributeValues).toBeUndefined();
    expect(stored.Item.version.N).toBe('1');
  });

  test('rejects invalid input before reading or writing', async () => {
    const cases = [
      { tags: ['a', ''] },
      { tags: 'a' },
      { tags: Array.from({ length: 51 }, (_, i) => `t${i}`) },
      { username: 'x'.repeat(513) },
      { password: 'x'.repeat(100_001) },
      { favorite: 'yes' },
      { encrypted: 'yes' },
      { user_id: 42 },
      { site: 'x'.repeat(513) },
    ];
    for (const body of cases) {
      expect((await handler(editEvent(body))).statusCode).toBe(400);
    }
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test('merges duplicate tags', async () => {
    await handler(editEvent({ tags: ['a', 'a', 'b'] }));

    expect(puts()[0].Item.tags.SS).toEqual(['a', 'b']);
  });

  test('refuses an edit that needs more than 100 writes', async () => {
    const many = Array.from({ length: 60 }, (_, i) => item({ user: `old-${i}` }));
    ddbMock.on(QueryCommand).resolves({ Items: many });

    const result = await handler(editEvent({ sharedWith: { users: Array.from({ length: 50 }, (_, i) => `new-${i}`) } }));

    expect(result.statusCode).toBe(400);
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  test('should return 400 for missing site parameter', async () => {
    const result = await handler({ headers: { Authorization: 'Bearer token' }, body: JSON.stringify({}) });

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).message).toBe('Missing site parameter');
  });

  test('should return 400 for invalid site format', async () => {
    const result = await handler(editEvent({ site: 'gmail' }));

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).message).toContain('Invalid site format');
  });

  test('should return 400 for notes exceeding max length', async () => {
    const result = await handler(editEvent({ notes: 'x'.repeat(501) }));

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).message).toBe('Notes cannot exceed 500 characters');
  });

  test('should return 404 when password not found', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const result = await handler(editEvent({ username: 'bob' }));

    expect(result.statusCode).toBe(404);
  });

  test('should return 401 for unauthorized access', async () => {
    utils.verifyToken.mockRejectedValueOnce(new Error('Unauthorized'));

    const result = await handler(editEvent({}));

    expect(result.statusCode).toBe(401);
  });

  test('should return 500 for other errors', async () => {
    ddbMock.on(QueryCommand).rejects(new Error('Database error'));

    const result = await handler(editEvent({ username: 'bob' }));

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).message).toBe('Database error');
  });
});
