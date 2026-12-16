// Mock AWS SDK
const mockSend = jest.fn();

// Mock console.error to suppress error messages during tests
const originalConsoleError = console.error;
beforeAll(() => {
  console.error = jest.fn();
});

afterAll(() => {
  console.error = originalConsoleError;
});

jest.mock('@aws-sdk/client-cognito-identity-provider', () => {
  const originalModule = jest.requireActual('@aws-sdk/client-cognito-identity-provider');
  
  return {
    __esModule: true,
    ...originalModule,
    CognitoIdentityProviderClient: jest.fn().mockImplementation(() => ({
      send: mockSend
    })),
    ListGroupsCommand: jest.fn().mockImplementation(params => ({
      ...params,
      constructor: { name: 'ListGroupsCommand' }
    }))
  };
});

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
  verifyToken: jest.fn((token) => {
    if (!token) return Promise.reject(new Error('Unauthorized'));
    return Promise.resolve({ sub: 'admin1', 'cognito:groups': ['Admin'] });
  }),
  formatResponse: jest.fn((status, body) => ({ statusCode: status, body: JSON.stringify(body) })),
  getCurrentGroups: jest.fn(async (decoded) => decoded?.['cognito:groups'] || []),
  ...(({ normalizeShareTargets, rolesForGroups, HttpError }) => ({ normalizeShareTargets, rolesForGroups, HttpError }))(
    jest.requireActual('../layers/nodejs/utils.js')
  )
}), { virtual: true });

// Set environment variables
process.env.USER_POOL_ID = 'test-user-pool-id';
process.env.AWS_REGION = 'us-east-1';

let handler;
import { CognitoIdentityProviderClient, ListGroupsCommand } from '@aws-sdk/client-cognito-identity-provider';
import * as utils from '/opt/utils.js';

beforeAll(async () => {
  // Dynamically import the handler after mocks are set
  handler = (await import('../list_groups/index.js')).handler;
});

describe('list_groups Lambda', () => {
  beforeEach(() => {
    // Reset mocks
    jest.clearAllMocks();
  });

  it('should list groups successfully', async () => {
    // Mock event
    const event = {
      headers: { Authorization: 'Bearer validToken' }
    };

    // Mock Cognito response
    mockSend.mockResolvedValueOnce({
      Groups: [
        { GroupName: 'Admins' },
        { GroupName: 'Developers' },
        { GroupName: 'Users' }
      ],
      NextToken: null
    });

    // Call handler
    const response = await handler(event);

    // Verify response
    expect(response.statusCode).toBe(200);
    const responseBody = JSON.parse(response.body);
    expect(responseBody).toEqual({
      groups: [
        { value: 'Admins', label: 'Admins' },
        { value: 'Developers', label: 'Developers' },
        { value: 'Users', label: 'Users' }
      ]
    });

    // Verify Cognito call
    expect(mockSend).toHaveBeenCalledTimes(1);
    const listGroupsCommand = mockSend.mock.calls[0][0];
    expect(listGroupsCommand.constructor.name).toBe('ListGroupsCommand');
    expect(listGroupsCommand.UserPoolId).toBe('test-user-pool-id');
    expect(listGroupsCommand.Limit).toBe(60);
  });

  it('should handle pagination when listing groups', async () => {
    // Mock event
    const event = {
      headers: { Authorization: 'Bearer validToken' }
    };

    // Mock Cognito responses with pagination
    mockSend
      .mockResolvedValueOnce({
        Groups: [
          { GroupName: 'Admins' },
          { GroupName: 'Developers' }
        ],
        NextToken: 'page2Token'
      })
      .mockResolvedValueOnce({
        Groups: [
          { GroupName: 'Users' },
          { GroupName: 'Guests' }
        ],
        NextToken: null
      });

    // Call handler
    const response = await handler(event);

    // Verify response
    expect(response.statusCode).toBe(200);
    const responseBody = JSON.parse(response.body);
    expect(responseBody).toEqual({
      groups: [
        { value: 'Admins', label: 'Admins' },
        { value: 'Developers', label: 'Developers' },
        { value: 'Guests', label: 'Guests' },
        { value: 'Users', label: 'Users' }
      ]
    });

    // Verify Cognito calls
    expect(mockSend).toHaveBeenCalledTimes(2);
    
    // First call should not have NextToken
    const firstCommand = mockSend.mock.calls[0][0];
    expect(firstCommand.constructor.name).toBe('ListGroupsCommand');
    expect(firstCommand.NextToken).toBeUndefined();
    
    // Second call should have NextToken
    const secondCommand = mockSend.mock.calls[1][0];
    expect(secondCommand.constructor.name).toBe('ListGroupsCommand');
    expect(secondCommand.NextToken).toBe('page2Token');
  });

  it('should return empty array when no groups exist', async () => {
    // Mock event
    const event = {
      headers: { Authorization: 'Bearer validToken' }
    };

    // Mock Cognito response with no groups
    mockSend.mockResolvedValueOnce({
      Groups: [],
      NextToken: null
    });

    // Call handler
    const response = await handler(event);

    // Verify response
    expect(response.statusCode).toBe(200);
    const responseBody = JSON.parse(response.body);
    expect(responseBody).toEqual({
      groups: []
    });

    // Verify Cognito call
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('should return 403 for a user who is not in the Admin group', async () => {
    utils.verifyToken.mockResolvedValueOnce({ sub: 'user1', 'cognito:groups': ['Users'] });

    const response = await handler({ headers: { Authorization: 'Bearer valid-token' } });

    expect(response.statusCode).toBe(403);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('should return 403 for an admin token whose user is no longer an Admin', async () => {
    const forbidden = Object.assign(new Error('Forbidden: Only Admin users can perform this action'), { statusCode: 403 });
    utils.requireAdmin.mockRejectedValueOnce(forbidden);

    const response = await handler({ headers: { Authorization: 'Bearer valid-token' } });

    expect(response.statusCode).toBe(403);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('should return 429 when Cognito throttles the membership check', async () => {
    const throttled = Object.assign(new Error('Too many requests. Try again in a moment'), { statusCode: 429 });
    utils.requireAdmin.mockRejectedValueOnce(throttled);

    const response = await handler({ headers: { Authorization: 'Bearer valid-token' } });

    expect(response.statusCode).toBe(429);
  });

  it('should return 403 for a user with no groups', async () => {
    utils.verifyToken.mockResolvedValueOnce({ sub: 'user1' });

    const response = await handler({ headers: { Authorization: 'Bearer valid-token' } });

    expect(response.statusCode).toBe(403);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('should return 401 for unauthorized access', async () => {
    // Mock event with no token
    const event = {
      headers: {}
    };

    // Mock verifyToken to reject
    utils.verifyToken.mockRejectedValueOnce(new Error('Unauthorized'));

    // Call handler
    const response = await handler(event);

    // Verify response
    expect(response.statusCode).toBe(401);
    const responseBody = JSON.parse(response.body);
    expect(responseBody).toEqual({ message: 'Unauthorized' });

    // Verify no Cognito calls
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('should return 500 for other errors', async () => {
    // Mock event
    const event = {
      headers: { Authorization: 'Bearer validToken' }
    };

    // Mock Cognito to throw an error
    mockSend.mockRejectedValueOnce(new Error('Cognito service error'));

    // Call handler
    const response = await handler(event);

    // Verify response
    expect(response.statusCode).toBe(500);
    const responseBody = JSON.parse(response.body);
    expect(responseBody).toEqual({ message: 'Cognito service error' });

    // Verify Cognito call was attempted
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('should sort groups alphabetically', async () => {
    // Mock event
    const event = {
      headers: { Authorization: 'Bearer validToken' }
    };

    // Mock Cognito response with unsorted groups
    mockSend.mockResolvedValueOnce({
      Groups: [
        { GroupName: 'Zebras' },
        { GroupName: 'Apples' },
        { GroupName: 'Monkeys' }
      ],
      NextToken: null
    });

    // Call handler
    const response = await handler(event);

    // Verify response has sorted groups
    expect(response.statusCode).toBe(200);
    const responseBody = JSON.parse(response.body);
    expect(responseBody).toEqual({
      groups: [
        { value: 'Apples', label: 'Apples' },
        { value: 'Monkeys', label: 'Monkeys' },
        { value: 'Zebras', label: 'Zebras' }
      ]
    });

    // Verify Cognito call
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});
