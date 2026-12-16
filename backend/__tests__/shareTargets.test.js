/**
 * Tests for the sharing and membership helpers of the utils.js Lambda layer.
 */
import { mockClient } from 'aws-sdk-client-mock';
import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  AdminListGroupsForUserCommand,
} from '@aws-sdk/client-cognito-identity-provider';

process.env.USER_POOL_ID = 'test-user-pool-id';
process.env.AWS_REGION = 'us-east-1';

const cognitoMock = mockClient(CognitoIdentityProviderClient);

let utils;

beforeAll(async () => {
  utils = await import('../layers/nodejs/utils.js');
});

beforeEach(() => {
  cognitoMock.reset();
});

describe('requireAdmin', () => {
  test('refuses a token without Admin, without asking Cognito', async () => {
    await expect(utils.requireAdmin({ username: 'alice', 'cognito:groups': ['team'] }))
      .rejects.toMatchObject({ statusCode: 403, message: 'Forbidden: Only Admin users can perform this action' });
    await expect(utils.requireAdmin({ username: 'alice' })).rejects.toMatchObject({ statusCode: 403 });
    expect(cognitoMock.calls()).toHaveLength(0);
  });

  test('refuses a token issued before the user was removed from Admin', async () => {
    cognitoMock.on(AdminGetUserCommand).resolves({ Enabled: true });
    cognitoMock.on(AdminListGroupsForUserCommand).resolves({ Groups: [{ GroupName: 'team' }] });

    await expect(utils.requireAdmin({ username: 'alice', 'cognito:groups': ['Admin'] }))
      .rejects.toMatchObject({ statusCode: 403 });
  });

  test('refuses a disabled admin', async () => {
    cognitoMock.on(AdminGetUserCommand).resolves({ Enabled: false });

    await expect(utils.requireAdmin({ username: 'alice', 'cognito:groups': ['Admin'] }))
      .rejects.toMatchObject({ statusCode: 403, message: 'Forbidden: Account is disabled' });
  });

  test('returns the current groups of an admin', async () => {
    cognitoMock.on(AdminGetUserCommand).resolves({ Enabled: true });
    cognitoMock.on(AdminListGroupsForUserCommand).resolves({ Groups: [{ GroupName: 'Admin' }, { GroupName: 'team' }] });

    expect(await utils.requireAdmin({ username: 'alice', 'cognito:groups': ['Admin'] })).toEqual(['Admin', 'team']);
  });
});

describe('getCurrentGroups', () => {
  test('returns the groups that Cognito has now, across pages', async () => {
    cognitoMock.on(AdminGetUserCommand).resolves({ Enabled: true });
    cognitoMock.on(AdminListGroupsForUserCommand)
      .resolvesOnce({ Groups: [{ GroupName: 'team' }], NextToken: 'next' })
      .resolvesOnce({ Groups: [{ GroupName: 'Admin' }] });

    const groups = await utils.getCurrentGroups({ username: 'alice', 'cognito:groups': ['stale'] });

    expect(groups).toEqual(['team', 'Admin']);
    expect(cognitoMock.commandCalls(AdminGetUserCommand)[0].args[0].input)
      .toEqual({ UserPoolId: 'test-user-pool-id', Username: 'alice' });
    expect(cognitoMock.commandCalls(AdminListGroupsForUserCommand)[1].args[0].input.NextToken).toBe('next');
  });

  test('reads the username of an ID token', async () => {
    cognitoMock.on(AdminGetUserCommand).resolves({ Enabled: true });
    cognitoMock.on(AdminListGroupsForUserCommand).resolves({ Groups: [] });

    await utils.getCurrentGroups({ 'cognito:username': 'bob' });

    expect(cognitoMock.commandCalls(AdminGetUserCommand)[0].args[0].input.Username).toBe('bob');
  });

  test('never returns the reserved NONE placeholder as a group', async () => {
    cognitoMock.on(AdminGetUserCommand).resolves({ Enabled: true });
    cognitoMock.on(AdminListGroupsForUserCommand).resolves({ Groups: [{ GroupName: 'NONE' }, { GroupName: 'team' }] });

    expect(await utils.getCurrentGroups({ username: 'alice' })).toEqual(['team']);
  });

  test('refuses a disabled account with 403', async () => {
    cognitoMock.on(AdminGetUserCommand).resolves({ Enabled: false });

    await expect(utils.getCurrentGroups({ username: 'alice' }))
      .rejects.toMatchObject({ statusCode: 403, message: 'Forbidden: Account is disabled' });
    expect(cognitoMock.commandCalls(AdminListGroupsForUserCommand)).toHaveLength(0);
  });

  test('refuses a deleted user with 401', async () => {
    const notFound = new Error('User does not exist.');
    notFound.name = 'UserNotFoundException';
    cognitoMock.on(AdminGetUserCommand).rejects(notFound);

    await expect(utils.getCurrentGroups({ username: 'alice' }))
      .rejects.toMatchObject({ statusCode: 401 });
  });

  test('refuses a token without a username with 401', async () => {
    await expect(utils.getCurrentGroups({ sub: 'x' })).rejects.toMatchObject({ statusCode: 401 });
    await expect(utils.getCurrentGroups(undefined)).rejects.toMatchObject({ statusCode: 401 });
  });

  test('turns Cognito throttling into 429', async () => {
    const throttled = new Error('Rate exceeded');
    throttled.name = 'TooManyRequestsException';
    cognitoMock.on(AdminGetUserCommand).rejects(throttled);

    await expect(utils.getCurrentGroups({ username: 'alice' }))
      .rejects.toMatchObject({ statusCode: 429, message: 'Too many requests. Try again in a moment' });
  });

  test('passes other Cognito errors on', async () => {
    cognitoMock.on(AdminGetUserCommand).rejects(new Error('Throttled'));

    await expect(utils.getCurrentGroups({ username: 'alice' })).rejects.toThrow('Throttled');
  });
});

describe('normalizeShareTargets', () => {
  test('accepts groups the caller belongs to, and removes duplicates', () => {
    expect(utils.normalizeShareTargets(
      { users: ['u1', 'u1'], groups: ['team', 'team'], roles: { team: 'editor' } },
      { allowedGroups: ['team'] }
    )).toEqual({ users: ['u1'], groups: ['team'], roles: { team: 'editor' } });
  });

  test('accepts a group the secret is already shared with', () => {
    expect(utils.normalizeShareTargets({ groups: ['old'] }, { allowedGroups: [], existingGroups: ['old'] }).groups)
      .toEqual(['old']);
  });

  test('refuses a group the caller does not belong to with 403', () => {
    expect(() => utils.normalizeShareTargets({ groups: ['Admin'] }, { allowedGroups: ['team'] }))
      .toThrow(expect.objectContaining({ statusCode: 403 }));
  });

  test('keeps only roles of the shared groups', () => {
    expect(utils.normalizeShareTargets(
      { groups: ['team'], roles: { team: 'viewer', other: 'editor', __proto__: { x: 1 } } },
      { allowedGroups: ['team'] }
    ).roles).toEqual({ team: 'viewer' });
  });

  test('treats missing input as no targets', () => {
    expect(utils.normalizeShareTargets(undefined)).toEqual({ users: [], groups: [], roles: {} });
    expect(utils.normalizeShareTargets({ users: null, roles: null })).toEqual({ users: [], groups: [], roles: {} });
  });

  test.each([
    ['sharedWith is not an object', 'x'],
    ['sharedWith is an array', []],
    ['users is not an array', { users: 'u1' }],
    ['an entry is not a string', { users: [1] }],
    ['an entry is empty', { users: ['  '] }],
    ['an entry is too long', { users: ['x'.repeat(129)] }],
    ['an entry is the NONE placeholder', { groups: ['NONE'] }],
    ['roles is not an object', { roles: 'editor' }],
    ['roles is an array', { roles: [] }],
    ['a role is not viewer or editor', { groups: ['team'], roles: { team: 'owner' } }],
    ['there are more than 50 targets', { users: Array.from({ length: 51 }, (_, i) => `u${i}`) }],
  ])('refuses the request with 400 when %s', (_, sharedWith) => {
    expect(() => utils.normalizeShareTargets(sharedWith, { allowedGroups: ['team'] }))
      .toThrow(expect.objectContaining({ statusCode: 400 }));
  });

  test('accepts exactly 50 targets', () => {
    const users = Array.from({ length: 50 }, (_, i) => `u${i}`);
    expect(utils.normalizeShareTargets({ users }).users).toHaveLength(utils.MAX_SHARE_TARGETS);
  });
});

describe('rolesForGroups', () => {
  test('keeps the roles of the given groups only', () => {
    expect(utils.rolesForGroups({ a: 'editor', b: 'viewer' }, ['a'])).toEqual({ a: 'editor' });
  });

  test('returns no roles for input that is not an object', () => {
    expect(utils.rolesForGroups(null, ['a'])).toEqual({});
    expect(utils.rolesForGroups(['editor'], ['0'])).toEqual({});
  });
});

describe('HttpError', () => {
  test('carries the status code', () => {
    const error = new utils.HttpError(409, 'Conflict');
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ statusCode: 409, message: 'Conflict', name: 'HttpError' });
  });
});
