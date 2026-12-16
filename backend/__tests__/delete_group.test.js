import { mockClient } from 'aws-sdk-client-mock';
import { CognitoIdentityProviderClient, DeleteGroupCommand } from '@aws-sdk/client-cognito-identity-provider';

process.env.TABLE_PREFIX = 'Test_';
process.env.USER_POOL_ID = 'test-user-pool-id';

jest.mock('/opt/utils.js', () => ({
  // Same rule as the layer: Admin in the token, then (in the layer) in Cognito.
  requireAdmin: jest.fn(async (decoded) => {
    if (!(decoded?.['cognito:groups'] || []).includes('Admin')) {
      const error = new Error('Forbidden: Only Admin users can perform this action');
      error.statusCode = 403;
      throw error;
    }
    return decoded['cognito:groups'];
  }),
  __esModule: true,
  getAuthToken: jest.fn((event) => event.headers?.Authorization?.replace('Bearer ', '') || ''),
  verifyToken: jest.fn((token) => token ? {
    sub: 'admin-user-id',
    'cognito:groups': ['Admin'],
    email: 'admin@example.com',
    username: 'admin'
  } : Promise.reject(new Error('Unauthorized'))),
  parseBody: jest.fn((body) => JSON.parse(body)),
  formatResponse: jest.fn((status, body) => ({ statusCode: status, body: JSON.stringify(body) }))
}), { virtual: true });

jest.mock('/opt/groupShares.js', () => ({
  removeGroupShares: jest.fn().mockResolvedValue(0),
}), { virtual: true });

const cognitoMock = mockClient(CognitoIdentityProviderClient);

let handler;
let utils;
let groupShares;

beforeAll(async () => {
  console.error = jest.fn();
  utils = await import('/opt/utils.js');
  groupShares = await import('/opt/groupShares.js');
  handler = (await import('../delete_group/index.js')).handler;
});

const eventFor = (groupName) => ({
  headers: { Authorization: 'Bearer test-token' },
  body: JSON.stringify(groupName === undefined ? {} : { groupName }),
});

const notFound = () => Object.assign(new Error('Group not found'), { name: 'ResourceNotFoundException' });

describe('delete_group Lambda', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    cognitoMock.reset();
    cognitoMock.on(DeleteGroupCommand).resolves({});
    groupShares.removeGroupShares.mockResolvedValue(0);
  });

  test('deletes a group that has no shares', async () => {
    const result = await handler(eventFor('TestGroup'));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ message: 'Group deleted successfully', removedShares: 0 });
    expect(cognitoMock.commandCalls(DeleteGroupCommand)[0].args[0].input).toEqual({
      GroupName: 'TestGroup',
      UserPoolId: 'test-user-pool-id',
    });
    expect(groupShares.removeGroupShares).toHaveBeenCalledWith('TestGroup');
  });

  test('deletes the group first, then removes its shares', async () => {
    const order = [];
    cognitoMock.on(DeleteGroupCommand).callsFake(() => { order.push('delete group'); return {}; });
    groupShares.removeGroupShares.mockImplementation(async () => { order.push('remove shares'); return 4; });

    const result = await handler(eventFor('TestGroup'));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).removedShares).toBe(4);
    // The group is gone before any share is touched: a failed cleanup grants nothing.
    expect(order).toEqual(['delete group', 'remove shares']);
  });

  test('does not remove any share when deleting the group fails', async () => {
    cognitoMock.on(DeleteGroupCommand).rejects(new Error('Service error'));

    const result = await handler(eventFor('TestGroup'));

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).message).toBe('Service error');
    expect(groupShares.removeGroupShares).not.toHaveBeenCalled();
  });

  test('says how to finish when removing the shares fails after the group was deleted', async () => {
    groupShares.removeGroupShares.mockRejectedValue(new Error('DynamoDB error'));

    const result = await handler(eventFor('TestGroup'));

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).message).toBe(
      'The group was deleted, but removing its shares failed. Delete the group again to finish'
    );
  });

  test('finishes the cleanup of a group that an earlier request deleted', async () => {
    cognitoMock.on(DeleteGroupCommand).rejects(notFound());
    groupShares.removeGroupShares.mockResolvedValue(2);

    const result = await handler(eventFor('TestGroup'));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).removedShares).toBe(2);
  });

  test('should return 404 when group not found and it left no shares', async () => {
    cognitoMock.on(DeleteGroupCommand).rejects(notFound());

    const result = await handler(eventFor('NonExistentGroup'));

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body)).toEqual({ message: 'Group not found' });
  });

  test('should return 400 when trying to delete Admin group', async () => {
    const result = await handler(eventFor('Admin'));

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toEqual({ message: 'Cannot delete the Admin group' });
    expect(cognitoMock.calls()).toHaveLength(0);
    expect(groupShares.removeGroupShares).not.toHaveBeenCalled();
  });

  test('should return 400 when trying to delete admin group (case insensitive)', async () => {
    const result = await handler(eventFor('admin'));

    expect(result.statusCode).toBe(400);
    expect(cognitoMock.calls()).toHaveLength(0);
  });

  test('refuses the reserved NONE name, which would remove every unshared item', async () => {
    const result = await handler(eventFor('NONE'));

    expect(result.statusCode).toBe(400);
    expect(groupShares.removeGroupShares).not.toHaveBeenCalled();
    expect(cognitoMock.calls()).toHaveLength(0);
  });

  test('should return 403 when user is not an Admin', async () => {
    utils.verifyToken.mockResolvedValueOnce({ sub: 'regular-user-id', 'cognito:groups': ['Users'] });

    const result = await handler(eventFor('TestGroup'));

    expect(result.statusCode).toBe(403);
    expect(JSON.parse(result.body)).toEqual({ message: 'Forbidden: Only Admin users can perform this action' });
    expect(cognitoMock.calls()).toHaveLength(0);
    expect(groupShares.removeGroupShares).not.toHaveBeenCalled();
  });

  test('should return 400 for missing groupName', async () => {
    const result = await handler(eventFor(undefined));

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).message).toContain('Missing groupName parameter');
  });

  test('should return 401 for unauthorized access', async () => {
    utils.verifyToken.mockRejectedValueOnce(new Error('Unauthorized'));

    const result = await handler(eventFor('TestGroup'));

    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body).message).toBe('Unauthorized');
  });
});
