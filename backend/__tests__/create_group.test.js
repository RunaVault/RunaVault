// Mock AWS SDK. GetGroup answers "not found" unless a test says otherwise.
const mockGroupNotFound = () => Object.assign(new Error('Group not found'), { name: 'ResourceNotFoundException' });
const mockSend = jest.fn((command) =>
  command.kind === 'GetGroup' ? Promise.reject(mockGroupNotFound()) : Promise.resolve({}));

jest.mock('@aws-sdk/client-cognito-identity-provider', () => ({
  __esModule: true,
  CognitoIdentityProviderClient: jest.fn().mockImplementation(() => ({
    send: mockSend
  })),
  CreateGroupCommand: jest.fn().mockImplementation(params => ({ params, kind: 'CreateGroup' })),
  GetGroupCommand: jest.fn().mockImplementation(params => ({ params, kind: 'GetGroup' }))
}));

jest.mock('/opt/groupShares.js', () => ({
  removeGroupShares: jest.fn().mockResolvedValue(0)
}), { virtual: true });

// Mock utils module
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

let handler;
import { CognitoIdentityProviderClient, CreateGroupCommand } from '@aws-sdk/client-cognito-identity-provider';
import * as utils from '/opt/utils.js';
import { removeGroupShares } from '/opt/groupShares.js';

// Set up environment variables
process.env.USER_POOL_ID = 'test-user-pool-id';

beforeAll(async () => {
  console.error = jest.fn();
  // Dynamically import the handler after mocks are set
  handler = (await import('../create_group/index.js')).handler;
});

describe('create_group Lambda', () => {
  beforeEach(() => {
    // Reset mocks
    jest.clearAllMocks();
  });

  test('should create group successfully', async () => {
    const event = {
      headers: {
        Authorization: 'Bearer test-token'
      },
      body: JSON.stringify({
        groupName: 'TestGroup',
        description: 'Test group description',
        precedence: 10
      })
    };

    const result = await handler(event);
    
    expect(utils.getAuthToken).toHaveBeenCalledWith(event);
    expect(utils.verifyToken).toHaveBeenCalledWith('test-token');
    // GetGroup, then CreateGroup
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(removeGroupShares).toHaveBeenCalledWith('TestGroup');
    
    expect(CreateGroupCommand).toHaveBeenCalledWith({
      GroupName: 'TestGroup',
      UserPoolId: 'test-user-pool-id',
      Description: 'Test group description',
      Precedence: 10,
      RoleArn: undefined
    });
    
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({
      message: 'Group created successfully'
    });
  });

  test('should create group with minimal parameters', async () => {
    const event = {
      headers: {
        Authorization: 'Bearer test-token'
      },
      body: JSON.stringify({
        groupName: 'MinimalGroup'
      })
    };

    const result = await handler(event);
    
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(CreateGroupCommand).toHaveBeenCalledWith({
      GroupName: 'MinimalGroup',
      UserPoolId: 'test-user-pool-id',
      Description: undefined,
      Precedence: undefined,
      RoleArn: undefined
    });
    
    expect(result.statusCode).toBe(200);
  });

  test('should return 403 when user is not an Admin', async () => {
    // Override verifyToken mock for this test only
    utils.verifyToken.mockResolvedValueOnce({
      sub: 'regular-user-id',
      'cognito:groups': ['Users'],
      email: 'user@example.com',
      username: 'user'
    });

    const event = {
      headers: {
        Authorization: 'Bearer test-token'
      },
      body: JSON.stringify({
        groupName: 'TestGroup'
      })
    };

    const result = await handler(event);
    
    expect(result.statusCode).toBe(403);
    expect(JSON.parse(result.body)).toEqual({
      message: 'Forbidden: Only Admin users can perform this action'
    });
  });

  test('should refuse the reserved NONE group name', async () => {
    const result = await handler({
      headers: { Authorization: 'Bearer test-token' },
      body: JSON.stringify({ groupName: 'NONE' })
    });

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).message).toBe('Invalid groupName: NONE is reserved');
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('should return 400 for missing groupName', async () => {
    const event = {
      headers: {
        Authorization: 'Bearer test-token'
      },
      body: JSON.stringify({
        description: 'Missing group name'
      })
    };

    const result = await handler(event);
    
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).message).toContain('Missing groupName parameter');
  });

  test('should return 401 for unauthorized access', async () => {
    // Make verifyToken reject with Unauthorized error
    utils.verifyToken.mockRejectedValueOnce(new Error('Unauthorized'));

    const event = {
      headers: {
        Authorization: 'Bearer invalid-token'
      },
      body: JSON.stringify({
        groupName: 'TestGroup'
      })
    };

    const result = await handler(event);
    
    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body).message).toBe('Unauthorized');
  });

  test('should return 500 for other errors', async () => {
    // Make the send method reject with an error
    mockSend.mockRejectedValueOnce(new Error('Service error'));

    const event = {
      headers: {
        Authorization: 'Bearer test-token'
      },
      body: JSON.stringify({
        groupName: 'TestGroup'
      })
    };

    const result = await handler(event);
    
    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).message).toBe('Service error');
  });

  test('should refuse a group that exists, without touching its shares', async () => {
    mockSend.mockResolvedValueOnce({ Group: { GroupName: 'TestGroup' } });

    const result = await handler({
      headers: { Authorization: 'Bearer test-token' },
      body: JSON.stringify({ groupName: 'TestGroup' })
    });

    expect(result.statusCode).toBe(409);
    expect(removeGroupShares).not.toHaveBeenCalled();
    expect(CreateGroupCommand).not.toHaveBeenCalled();
  });

  test('should remove shares left by a deleted group of the same name before creating it', async () => {
    removeGroupShares.mockResolvedValueOnce(3);
    console.warn = jest.fn();

    const result = await handler({
      headers: { Authorization: 'Bearer test-token' },
      body: JSON.stringify({ groupName: 'Reused' })
    });

    expect(result.statusCode).toBe(200);
    expect(removeGroupShares).toHaveBeenCalledWith('Reused');
    expect(removeGroupShares.mock.invocationCallOrder[0])
      .toBeLessThan(CreateGroupCommand.mock.invocationCallOrder[0]);
  });

  test('should not create the group when removing old shares fails', async () => {
    removeGroupShares.mockRejectedValueOnce(new Error('DynamoDB error'));

    const result = await handler({
      headers: { Authorization: 'Bearer test-token' },
      body: JSON.stringify({ groupName: 'Reused' })
    });

    expect(result.statusCode).toBe(500);
    expect(CreateGroupCommand).not.toHaveBeenCalled();
  });

  test('should return 400 for a groupName that is not a string', async () => {
    const result = await handler({
      headers: { Authorization: 'Bearer test-token' },
      body: JSON.stringify({ groupName: ['a'] })
    });

    expect(result.statusCode).toBe(400);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
