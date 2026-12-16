// Set TABLE_PREFIX at the very top to ensure it's used everywhere
process.env.TABLE_PREFIX = "RunaVault_Test_";
// We'll import the handler dynamically to ensure mocks are set up first
let handler;
import { DynamoDBClient, GetItemCommand, QueryCommand } from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import "aws-sdk-client-mock-jest"; // Extends jest expect

// Mock the utils layer
// jest.mock must be at the top level
const mockVerifyToken = jest.fn();
const mockFormatResponse = jest.fn((statusCode, body) => ({
  statusCode,
  body: JSON.stringify(body),
  headers: { "Content-Type": "application/json" },
}));
const mockParseBody = jest.fn();
const mockGetAuthToken = jest.fn();
const mockGetCurrentGroups = jest.fn();

jest.mock("/opt/utils.js", () => ({
  __esModule: true,
  verifyToken: mockVerifyToken,
  formatResponse: mockFormatResponse,
  parseBody: mockParseBody,
  getAuthToken: mockGetAuthToken,
  getCurrentGroups: mockGetCurrentGroups,
}), { virtual: true });

const ddbMock = mockClient(DynamoDBClient);

describe("GetSecret Handler", () => {
  beforeAll(async () => {
    // Import the handler after mocks are set up
    const module = await import("../get_secret/index.js");
    handler = module.handler;
  });

  beforeEach(() => {
    ddbMock.reset();
    // Clear call counts and reset implementations for our /opt/utils.js mocks
    mockVerifyToken.mockClear().mockResolvedValue(undefined); 
    mockFormatResponse.mockClear();
    mockParseBody.mockClear();
    mockGetAuthToken.mockClear().mockReturnValue("valid-token");
    mockGetCurrentGroups.mockReset().mockResolvedValue([]);
    // TABLE_PREFIX is now set at the top and does not need to be set here
  });

  test("should return 401 if auth token is missing", async () => {
    mockGetAuthToken.mockImplementation(() => {
      throw new Error("Unauthorized: Missing token");
    });

    const event = { headers: {} };
    await handler(event);

    expect(mockFormatResponse).toHaveBeenCalledWith(401, { message: "Unauthorized: Missing token" });
  });

  test("should return 403 if verifyToken fails", async () => {
    mockVerifyToken.mockImplementation(() => {
      throw new Error("Forbidden: Invalid token signature");
    });
    
    const event = { headers: { Authorization: "Bearer invalid-token" } };
    await handler(event);
    expect(mockFormatResponse).toHaveBeenCalledWith(403, { message: "Forbidden: Invalid token signature" });
  });

  test("should return 403 if user claims (sub) are missing", async () => {
    const event = {
      headers: { Authorization: "Bearer valid-token" },
      requestContext: {
        authorizer: {
          jwt: {
            claims: { "cognito:groups": ["group1"] } // No 'sub'
          }
        }
      },
      body: JSON.stringify({ site: "example.com" })
    };
    mockParseBody.mockReturnValue({ site: "example.com" });

    await handler(event);
    expect(mockFormatResponse).toHaveBeenCalledWith(403, { message: "Forbidden - Invalid Token" });
  });
  
  test("should return 400 if 'site' is missing in request body", async () => {
    const event = {
      headers: { Authorization: "Bearer valid-token" },
      requestContext: { authorizer: { jwt: { claims: { sub: "test-user-id" } } } },
      body: JSON.stringify({}), // Empty body
    };
    mockParseBody.mockReturnValue({}); // parseBody returns empty object

    await handler(event);
    expect(mockFormatResponse).toHaveBeenCalledWith(400, { message: "Missing site parameter" });
  });

  test("should return 200 with secret on successful direct retrieval (no subdirectory)", async () => {
    const mockUserId = "test-user-id";
    const mockSite = "example.com";
    const mockUsername = "user@example.com";
    const mockPasswordData = { encryptedPassword: "encryptedPass", sharedWith: {} };
    
    const event = {
      headers: { Authorization: "Bearer valid-token" },
      requestContext: {
        authorizer: {
          jwt: {
            claims: { sub: mockUserId, "cognito:groups": [] }
          }
        }
      },
      body: JSON.stringify({ site: mockSite })
    };
    mockParseBody.mockReturnValue({ site: mockSite });

    ddbMock.on(GetItemCommand, {
      TableName: `${process.env.TABLE_PREFIX}passwords`,
      Key: { user_id: { S: mockUserId }, site: { S: mockSite } },
    }).resolves({
      Item: {
        user_id: { S: mockUserId },
        site: { S: mockSite },
        username: { S: mockUsername },
        password: { S: JSON.stringify(mockPasswordData) },
        subdirectory: { S: "default" }
      }
    });

    await handler(event);

    expect(ddbMock).toHaveReceivedCommandWith(GetItemCommand, {TableName: `${process.env.TABLE_PREFIX}passwords`, Key: { user_id: { S: mockUserId }, site: { S: mockSite } }});
    expect(mockFormatResponse).toHaveBeenCalledWith(200, {
      site: mockSite,
      username: mockUsername,
      subdirectory: "default",
      password: JSON.stringify(mockPasswordData),
    });
  });

  test("should return 200 with secret on successful direct retrieval (with subdirectory)", async () => {
    const mockUserId = "test-user-id";
    const mockSite = "example.com";
    const mockSubdirectory = "work";
    const mockCompositeKey = `${mockSite}#${mockSubdirectory}`;
    const mockUsername = "user@example.com";
    const mockPasswordData = { encryptedPassword: "encryptedPass", sharedWith: {} };

    const event = {
      headers: { Authorization: "Bearer valid-token" },
      requestContext: {
        authorizer: {
          jwt: {
            claims: { sub: mockUserId, "cognito:groups": [] }
          }
        }
      },
      body: JSON.stringify({ site: mockSite, subdirectory: mockSubdirectory })
    };
    mockParseBody.mockReturnValue({ site: mockSite, subdirectory: mockSubdirectory });

    ddbMock.on(GetItemCommand, {
      TableName: `${process.env.TABLE_PREFIX}passwords`,
      Key: { user_id: { S: mockUserId }, site: { S: mockCompositeKey } },
    }).resolves({
      Item: {
        user_id: { S: mockUserId },
        site: { S: mockCompositeKey },
        username: { S: mockUsername },
        password: { S: JSON.stringify(mockPasswordData) },
        subdirectory: { S: mockSubdirectory }
      }
    });

    await handler(event);
    expect(ddbMock).toHaveReceivedCommandWith(GetItemCommand, {TableName: `${process.env.TABLE_PREFIX}passwords`, Key: { user_id: { S: mockUserId }, site: { S: mockCompositeKey } }});
    expect(mockFormatResponse).toHaveBeenCalledWith(200, {
      site: mockSite,
      username: mockUsername,
      subdirectory: mockSubdirectory,
      password: JSON.stringify(mockPasswordData),
    });
  });

  test("should return 200 with secret on successful group share retrieval (string array groups)", async () => {
    const mockUserId = "test-user-id";
    const mockSite = "group-site.com";
    const mockSubdirectory = "shared";
    const mockGroupId = "group1";
    const ownerOfSharedSecret = "owner-user-id";
    const mockUsername = "sharedUser";
    const groupEncryptedPassword = "groupSpecificEncryptedPassword";
    const originalPasswordData = { 
        encryptedPassword: "originalOwnerPassword", 
        sharedWith: { 
            groups: [{ groupId: mockGroupId, encryptedPassword: groupEncryptedPassword }]
        } 
    };
    
    const event = {
      headers: { Authorization: "Bearer valid-token" },
      requestContext: {
        authorizer: {
          jwt: {
            claims: { sub: mockUserId, "cognito:groups": [mockGroupId, "group2"] }
          }
        }
      },
      body: JSON.stringify({ site: mockSite, subdirectory: mockSubdirectory })
    };
    mockParseBody.mockReturnValue({ site: mockSite, subdirectory: mockSubdirectory });
    mockGetCurrentGroups.mockResolvedValue([mockGroupId, "group2"]);
    // Other groups have no shares.
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    // Direct secret not found
    ddbMock.on(GetItemCommand, {
      TableName: `${process.env.TABLE_PREFIX}passwords`,
      Key: { user_id: { S: mockUserId }, site: { S: `${mockSite}#${mockSubdirectory}` } }
    }).resolves({});
    // Direct group query returns empty
    ddbMock.on(QueryCommand, {
      TableName: `${process.env.TABLE_PREFIX}passwords`,
      KeyConditionExpression: "user_id = :user_id AND site = :site",
      ExpressionAttributeValues: { ":user_id": { S: mockUserId }, ":site": { S: `${mockSite}#${mockSubdirectory}` } }
    }).resolves({ Items: [] });
    // Group share query returns the group secret
    ddbMock.on(QueryCommand, {
      TableName: `${process.env.TABLE_PREFIX}passwords`,
      IndexName: "shared_with_groups-index",
      KeyConditionExpression: "shared_with_groups = :group_id",
      FilterExpression: "subdirectory = :subdirectory",
      ExpressionAttributeValues: {
        ":group_id": { S: mockGroupId },
        ":subdirectory": { S: mockSubdirectory },
      },
    }).resolves({
      Items: [{
        user_id: { S: ownerOfSharedSecret },
        site: { S: `${mockSite}#${mockSubdirectory}` }, 
        username: { S: mockUsername },
        password: { S: JSON.stringify(originalPasswordData) },
        subdirectory: { S: mockSubdirectory },
        shared_with_groups: { SS: [mockGroupId] } 
      }]
    });

    await handler(event);

    expect(ddbMock).toHaveReceivedCommandTimes(GetItemCommand, 1);
    // The own-key query, then one index query for each group: every group is searched
    // so that two matching shares are detected instead of returning the first.
    expect(ddbMock).toHaveReceivedCommandTimes(QueryCommand, 3);
    expect(mockFormatResponse).toHaveBeenCalledWith(200, {
      site: mockSite,
      username: mockUsername,
      subdirectory: mockSubdirectory,
      password: JSON.stringify({
          encryptedPassword: groupEncryptedPassword,
          sharedWith: originalPasswordData.sharedWith
      }),
    });
  });
  
  test("should return 404 if secret is not found directly or via group share", async () => {
    const mockUserId = "test-user-id";
    const mockSite = "nonexistent-site.com";
    
    const event = {
      headers: { Authorization: "Bearer valid-token" },
      requestContext: {
        authorizer: {
          jwt: {
            claims: { sub: mockUserId, "cognito:groups": ["group1"] }
          }
        }
      },
      body: JSON.stringify({ site: mockSite })
    };
    mockParseBody.mockReturnValue({ site: mockSite });
    mockGetCurrentGroups.mockResolvedValue(["group1"]);

    ddbMock.on(GetItemCommand, {
      TableName: `${process.env.TABLE_PREFIX}passwords`,
      Key: { user_id: { S: mockUserId }, site: { S: mockSite } },
    }).resolves({});
    // First QueryCommand: direct group query
    ddbMock.on(QueryCommand, {
      TableName: `${process.env.TABLE_PREFIX}passwords`,
      KeyConditionExpression: "user_id = :user_id AND site = :site",
      ExpressionAttributeValues: { ":user_id": { S: mockUserId }, ":site": { S: mockSite } },
    }).resolves({ Items: [] });
    // Second QueryCommand: group share query for "group1"
    ddbMock.on(QueryCommand, {
      TableName: `${process.env.TABLE_PREFIX}passwords`,
      IndexName: "shared_with_groups-index",
      KeyConditionExpression: "shared_with_groups = :group_id",
      FilterExpression: "subdirectory = :subdirectory",
      ExpressionAttributeValues: {
        ":group_id": { S: "group1" }, // From event.requestContext.authorizer.jwt.claims["cognito:groups"][0]
        ":subdirectory": { S: "default" }, // Default subdirectory when not provided in body
      },
    }).resolves({ Items: [] });

    await handler(event);

    expect(ddbMock).toHaveReceivedCommandTimes(GetItemCommand, 1);
    expect(ddbMock).toHaveReceivedCommandTimes(QueryCommand, 2);
    expect(mockFormatResponse).toHaveBeenCalledWith(404, { message: "Password not found" });
  });

  test("should return 500 if direct item is found but password data is incomplete", async () => {
    const mockUserId = "test-user-id";
    const mockSite = "incomplete-data.com";

    const event = {
      headers: { Authorization: "Bearer valid-token" },
      requestContext: { authorizer: { jwt: { claims: { sub: mockUserId } } } },
      body: JSON.stringify({ site: mockSite })
    };
    mockParseBody.mockReturnValue({ site: mockSite });

    ddbMock.on(GetItemCommand).resolves({
      Item: {
        user_id: { S: mockUserId },
        site: { S: mockSite },
        username: { S: "testuser" },
        // Missing password.S or it's malformed
      }
    });

    await handler(event);
    expect(mockFormatResponse).toHaveBeenCalledWith(500, { message: "Secret data is incomplete in the database" });
  });

  describe("group shares", () => {
    const userId = "member-id";
    const site = "team-site.com";
    const groupItem = (owner, passwordId, password = "pw") => ({
      user_id: { S: owner },
      site: { S: `${site}#${passwordId}#group:team` },
      username: { S: `user-of-${owner}` },
      password: { S: JSON.stringify({ encryptedPassword: password }) },
      subdirectory: { S: "default" },
      password_id: { S: passwordId },
    });
    const request = (body) => {
      mockParseBody.mockReturnValue({ site, ...body });
      return handler({
        headers: { Authorization: "Bearer valid-token" },
        requestContext: { authorizer: { jwt: { claims: { sub: userId, "cognito:groups": ["team"] } } } },
        body: JSON.stringify({ site, ...body }),
      });
    };
    const indexQueries = () => ddbMock.commandCalls(QueryCommand)
      .filter(call => call.args[0].input.IndexName === "shared_with_groups-index");

    beforeEach(() => {
      mockVerifyToken.mockResolvedValue({ sub: userId, username: "member", "cognito:groups": ["team"] });
      ddbMock.on(GetItemCommand).resolves({});
      ddbMock.on(QueryCommand, { KeyConditionExpression: "user_id = :user_id AND site = :site" })
        .resolves({ Items: [] });
    });

    test("uses current Cognito membership, not the group claim of the token", async () => {
      mockGetCurrentGroups.mockResolvedValue([]);
      ddbMock.on(QueryCommand, { IndexName: "shared_with_groups-index" })
        .resolves({ Items: [groupItem("owner", "pw1")] });

      await request({});

      expect(mockGetCurrentGroups).toHaveBeenCalledWith(expect.objectContaining({ sub: userId }));
      expect(indexQueries()).toHaveLength(0);
      expect(mockFormatResponse).toHaveBeenCalledWith(404, { message: "Password not found" });
    });

    test("refuses to guess when two owners share the same site name into the group", async () => {
      mockGetCurrentGroups.mockResolvedValue(["team"]);
      ddbMock.on(QueryCommand, { IndexName: "shared_with_groups-index" })
        .resolves({ Items: [groupItem("attacker", "pw9", "planted"), groupItem("owner", "pw1", "real")] });

      await request({});

      expect(mockFormatResponse).toHaveBeenCalledWith(409, {
        message: "Conflict: More than one shared secret matches. Give user_id and password_id",
      });
    });

    test("returns the secret of the owner that the request names", async () => {
      mockGetCurrentGroups.mockResolvedValue(["team"]);
      ddbMock.on(QueryCommand, { IndexName: "shared_with_groups-index" })
        .resolves({ Items: [groupItem("attacker", "pw9", "planted"), groupItem("owner", "pw1", "real")] });

      await request({ user_id: "owner" });

      const [status, body] = mockFormatResponse.mock.calls.at(-1);
      expect(status).toBe(200);
      expect(body.username).toBe("user-of-owner");
      expect(JSON.parse(body.password).encryptedPassword).toBe("real");
      // The caller's own partition is not searched for another owner's secret.
      expect(ddbMock).toHaveReceivedCommandTimes(GetItemCommand, 0);
    });

    test("matches the password_id when it is given", async () => {
      mockGetCurrentGroups.mockResolvedValue(["team"]);
      ddbMock.on(QueryCommand, { IndexName: "shared_with_groups-index" })
        .resolves({ Items: [groupItem("owner", "pw1", "first"), groupItem("owner", "pw2", "second")] });

      await request({ user_id: "owner", password_id: "pw2" });

      const [status, body] = mockFormatResponse.mock.calls.at(-1);
      expect(status).toBe(200);
      expect(JSON.parse(body.password).encryptedPassword).toBe("second");
    });

    test("returns 404 when no share of the named owner matches", async () => {
      mockGetCurrentGroups.mockResolvedValue(["team"]);
      ddbMock.on(QueryCommand, { IndexName: "shared_with_groups-index" })
        .resolves({ Items: [groupItem("attacker", "pw9")] });

      await request({ user_id: "owner" });

      expect(mockFormatResponse).toHaveBeenCalledWith(404, { message: "Password not found" });
    });

    test("returns the status of a membership error, such as a disabled account", async () => {
      mockGetCurrentGroups.mockRejectedValue(Object.assign(new Error("Forbidden: Account is disabled"), { statusCode: 403 }));

      await request({});

      expect(mockFormatResponse).toHaveBeenCalledWith(403, { message: "Forbidden: Account is disabled" });
    });
  });

});
