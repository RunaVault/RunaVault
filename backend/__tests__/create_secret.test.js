// Mock AWS SDK
const mockSend = jest.fn();

jest.mock('@aws-sdk/client-dynamodb', () => ({
  __esModule: true,
  DynamoDBClient: jest.fn().mockImplementation(() => ({
    send: mockSend
  })),
  PutItemCommand: jest.fn().mockImplementation(params => ({ params })),
  GetItemCommand: jest.fn().mockImplementation(params => ({ params }))
}));

// Mock uuid
jest.mock('uuid', () => ({
  v4: jest.fn().mockReturnValue('mock-uuid-12345')
}));

// Mock utils module
jest.mock('/opt/utils.js', () => ({
  __esModule: true,
  getAuthToken: jest.fn((event) => event.headers?.Authorization?.replace('Bearer ', '') || ''),
  verifyToken: jest.fn((token) => Promise.resolve({ sub: 'user1' })),
  parseBody: jest.fn((body) => JSON.parse(body)),
  formatResponse: jest.fn((status, body) => ({ statusCode: status, body: JSON.stringify(body) })),
  getCurrentGroups: jest.fn(async (decoded) => decoded?.['cognito:groups'] || []),
  ...(({ normalizeShareTargets, rolesForGroups, HttpError }) => ({ normalizeShareTargets, rolesForGroups, HttpError }))(
    jest.requireActual('../layers/nodejs/utils.js')
  )
}), { virtual: true });

let handler;
import { DynamoDBClient, PutItemCommand, GetItemCommand } from '@aws-sdk/client-dynamodb';
import * as utils from '/opt/utils.js';

beforeAll(async () => {
  // Dynamically import the handler after mocks are set
  handler = (await import('../create_secret/index.js')).handler;
});

describe('create_secret Lambda', () => {
  beforeEach(() => {
    // Reset mocks
    jest.clearAllMocks();
    
    // Default mock implementation for successful case
    mockSend.mockImplementation((command) => {
      if (command instanceof GetItemCommand) {
        return Promise.resolve({
          Item: {
            site: { S: command.params.Key.site.S },
            username: { S: 'testuser' },
            password: { S: 'securepassword' },
            encrypted: { BOOL: true },
            shared_with_roles: { M: {} },
            shared_with_groups: { S: 'NONE' },
            shared_with_users: { S: 'NONE' },
            subdirectory: { S: 'default' },
            notes: { S: 'Test secret' },
            tags: { SS: ['work', 'important'] },
            favorite: { BOOL: false },
            version: { N: '1' },
            last_modified: { S: new Date().toISOString() },
            password_id: { S: 'mock-uuid-12345' }
          }
        });
      }
      return Promise.resolve({});
    });
  });

  test('should return 400 for missing required fields', async () => {
    const event = {
      headers: {
        Authorization: 'Bearer test-token'
      },
      body: JSON.stringify({
        username: 'testuser',
        password: 'securepassword'
      })
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).message).toBe('Missing required parameters: site, username, and password are required');
  });

  test('should return 400 for invalid password format', async () => {
    const event = {
      headers: {
        Authorization: 'Bearer test-token'
      },
      body: JSON.stringify({
        site: 'example.com',
        username: 'testuser',
        password: '{invalid json}',  // starts with { but is not valid JSON
        encrypted: true,
        subdirectory: 'default'
      })
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).message).toBe('Invalid password format');
  });

  // New test for notes length validation
  test('should return 400 when notes exceed maximum length', async () => {
    const longNotes = 'a'.repeat(501); // Create a string longer than 500 characters
    
    const event = {
      headers: {
        Authorization: 'Bearer test-token'
      },
      body: JSON.stringify({
        site: 'example.com',
        username: 'testuser',
        password: 'securepassword',
        notes: longNotes
      })
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).message).toBe('Notes cannot exceed 500 characters');
  });

  // New test for item not found after creation
  test('should return 404 when item not found after creation', async () => {
    // Mock successful PutItemCommand but failed GetItemCommand
    mockSend.mockImplementation((command) => {
      if (command instanceof GetItemCommand) {
        return Promise.resolve({ Item: null }); // No item found
      }
      return Promise.resolve({});
    });

    const event = {
      headers: {
        Authorization: 'Bearer test-token'
      },
      body: JSON.stringify({
        site: 'example.com',
        username: 'testuser',
        password: 'securepassword',
        sharedWith: { 
          users: ['user2'], 
          groups: [],
          roles: {} 
        }
      })
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body).message).toBe('Password not found after creation');
  });

  // New test for authentication error
  test('rejects # in site or subdirectory, which would break the item key', async () => {
    for (const extra of [{ site: 'a#b' }, { site: 'x#group:team' }, { subdirectory: 'work#pw' }]) {
      const result = await handler({
        headers: { Authorization: 'Bearer test-token' },
        body: JSON.stringify({ site: 'example.com', username: 'u', password: 'p', ...extra }),
      });
      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body).message).toBe("site and subdirectory cannot contain '#'");
    }
    expect(mockSend).not.toHaveBeenCalled();
  });

  describe('share targets', () => {
    const createEvent = (sharedWith, extra = {}) => ({
      headers: { Authorization: 'Bearer test-token' },
      body: JSON.stringify({ site: 'example.com', username: 'u', password: 'p', sharedWith, ...extra }),
    });
    const storeItem = () => {
      mockSend.mockImplementation((command) => {
        if (command.params?.Key) {
          return Promise.resolve({ Item: {
            site: { S: 'example.com#id' }, username: { S: 'u' }, password: { S: 'p' },
            encrypted: { BOOL: true }, shared_with_roles: { M: {} }, subdirectory: { S: 'default' },
            notes: { S: '' }, tags: { SS: ['NONE'] }, favorite: { BOOL: false },
            version: { N: '1' }, last_modified: { S: 'now' }, password_id: { S: 'id' },
          } });
        }
        return Promise.resolve({});
      });
    };
    const groupPuts = () => PutItemCommand.mock.calls
      .map(([params]) => params.Item.shared_with_groups.S);

    test('shares into a group the user belongs to, and drops roles of other groups', async () => {
      utils.verifyToken.mockResolvedValueOnce({ sub: 'user1', username: 'user1', 'cognito:groups': ['team'] });
      storeItem();

      const result = await handler(createEvent({
        users: [], groups: ['team'], roles: { team: 'editor', other: 'editor' },
      }));

      expect(result.statusCode).toBe(200);
      expect(utils.getCurrentGroups).toHaveBeenCalled();
      expect(groupPuts()).toContain('team');
      expect(PutItemCommand.mock.calls[0][0].Item.shared_with_roles.M).toEqual({ team: { S: 'editor' } });
    });

    test('refuses a group the user does not belong to', async () => {
      utils.verifyToken.mockResolvedValueOnce({ sub: 'user1', username: 'user1', 'cognito:groups': ['team'] });

      const result = await handler(createEvent({ users: [], groups: ['Admin'], roles: {} }));

      expect(result.statusCode).toBe(403);
      expect(JSON.parse(result.body).message).toContain('Admin');
      expect(PutItemCommand).not.toHaveBeenCalled();
    });

    test('uses current membership, not the group claim of the token', async () => {
      utils.verifyToken.mockResolvedValueOnce({ sub: 'user1', username: 'user1', 'cognito:groups': ['team'] });
      utils.getCurrentGroups.mockResolvedValueOnce([]);

      const result = await handler(createEvent({ users: [], groups: ['team'], roles: {} }));

      expect(result.statusCode).toBe(403);
      expect(PutItemCommand).not.toHaveBeenCalled();
    });

    test('refuses more than 50 share targets', async () => {
      const users = Array.from({ length: 51 }, (_, i) => `user-${i}`);

      const result = await handler(createEvent({ users, groups: [], roles: {} }));

      expect(result.statusCode).toBe(400);
      expect(PutItemCommand).not.toHaveBeenCalled();
    });

    test('writes one item for a user named twice', async () => {
      storeItem();

      await handler(createEvent({ users: ['user2', 'user2'], groups: [], roles: {} }));

      const userPuts = PutItemCommand.mock.calls.map(([params]) => params.Item.shared_with_users.S);
      expect(userPuts.filter((user) => user === 'user2')).toHaveLength(1);
    });

    test('refuses a role that is not viewer or editor', async () => {
      utils.verifyToken.mockResolvedValueOnce({ sub: 'user1', username: 'user1', 'cognito:groups': ['team'] });

      const result = await handler(createEvent({ users: [], groups: ['team'], roles: { team: 'owner' } }));

      expect(result.statusCode).toBe(400);
    });

    test('refuses non-string targets and the reserved NONE name', async () => {
      expect((await handler(createEvent({ users: [{ id: 1 }], groups: [] }))).statusCode).toBe(400);
      expect((await handler(createEvent({ users: ['NONE'], groups: [] }))).statusCode).toBe(400);
      expect((await handler(createEvent({ users: 'user2', groups: [] }))).statusCode).toBe(400);
      expect(PutItemCommand).not.toHaveBeenCalled();
    });

    test('refuses oversized fields and duplicate tags are merged', async () => {
      expect((await handler(createEvent(undefined, { username: 'x'.repeat(513) }))).statusCode).toBe(400);
      expect((await handler(createEvent(undefined, { password: 'x'.repeat(100_001) }))).statusCode).toBe(400);
      expect((await handler(createEvent(undefined, { tags: Array.from({ length: 51 }, (_, i) => `t${i}`) }))).statusCode).toBe(400);
      expect((await handler(createEvent(undefined, { favorite: 'yes' }))).statusCode).toBe(400);
      expect(PutItemCommand).not.toHaveBeenCalled();

      storeItem();
      await handler(createEvent(undefined, { tags: ['a', 'a', 'b'] }));
      expect(PutItemCommand.mock.calls[0][0].Item.tags.SS).toEqual(['a', 'b']);
    });
  });

  test('should return 401 for unauthorized access', async () => {
    // Mock verifyToken to reject with Unauthorized error
    utils.verifyToken.mockImplementationOnce(() => {
      return Promise.reject(new Error('Unauthorized: Invalid token'));
    });

    const event = {
      headers: {
        Authorization: 'Bearer invalid-token'
      },
      body: JSON.stringify({
        site: 'example.com',
        username: 'testuser',
        password: 'securepassword'
      })
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body).message).toBe('Unauthorized: Invalid token');
  });

  // New test for missing token
  test('should return 401 when no token is provided', async () => {
    // Mock getAuthToken to throw Unauthorized error
    utils.getAuthToken.mockImplementationOnce(() => {
      throw new Error('Unauthorized: No token provided');
    });

    const event = {
      headers: {},
      body: JSON.stringify({
        site: 'example.com',
        username: 'testuser',
        password: 'securepassword'
      })
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body).message).toBe('Unauthorized: No token provided');
  });

  // New test for parseBody error
  test('should return 500 when body parsing fails', async () => {
    // Mock parseBody to throw an error
    utils.parseBody.mockImplementationOnce(() => {
      throw new Error('Body is not valid JSON');
    });

    const event = {
      headers: {
        Authorization: 'Bearer test-token'
      },
      body: '{invalid json}'
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).message).toBe('Body is not valid JSON');
  });
});