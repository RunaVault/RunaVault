import jwt from "jsonwebtoken";
import jwksClient from "jwks-rsa";
import { promisify } from "node:util";
import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  AdminListGroupsForUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";

const { USER_POOL_ID, AWS_REGION } = process.env;

// Limits on what one request may share. They bound the DynamoDB writes of a request
// (one item per share target) and keep TransactWriteItems under its 100-item limit.
export const MAX_SHARE_TARGETS = 50;
const MAX_TARGET_LENGTH = 128;
const VALID_ROLES = new Set(["viewer", "editor"]);

// An error that carries the HTTP status the handler should return.
export class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
  }
}

let cognitoClient;
// Every request now reads group membership from Cognito, so allow more retries (with
// the SDK's backoff) before a throttled call fails.
const getCognitoClient = () => (cognitoClient ??= new CognitoIdentityProviderClient({ maxAttempts: 5 }));

// The caller's group membership as Cognito has it now, not as the token claimed it
// when it was issued: a user removed from a group or disabled loses access at once.
export async function getCurrentGroups(decoded) {
  const username = decoded?.username || decoded?.["cognito:username"];
  if (!username) throw new HttpError(401, "Unauthorized: Token has no username");

  const client = getCognitoClient();
  try {
    const user = await client.send(new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: username }));
    if (user.Enabled === false) throw new HttpError(403, "Forbidden: Account is disabled");

    const groups = [];
    let nextToken;
    do {
      const response = await client.send(new AdminListGroupsForUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: username,
        Limit: 60,
        ...(nextToken && { NextToken: nextToken }),
      }));
      groups.push(...(response.Groups || []).map((group) => group.GroupName));
      nextToken = response.NextToken;
    } while (nextToken);
    // "NONE" marks unshared items in the shared_with_groups index: never a real group.
    return groups.filter((group) => group !== "NONE");
  } catch (error) {
    if (error.name === "UserNotFoundException") {
      throw new HttpError(401, "Unauthorized: User no longer exists");
    }
    if (error.name === "TooManyRequestsException") {
      throw new HttpError(429, "Too many requests. Try again in a moment");
    }
    throw error;
  }
}

// Admin rights as Cognito has them now. The token's groups are checked first, so that
// a caller who was never an admin costs no Cognito call; a token issued before the
// caller was removed from Admin is then refused by the current membership.
export async function requireAdmin(decoded) {
  const forbidden = () => new HttpError(403, "Forbidden: Only Admin users can perform this action");
  if (!(decoded?.["cognito:groups"] || []).includes("Admin")) throw forbidden();
  const groups = await getCurrentGroups(decoded);
  if (!groups.includes("Admin")) throw forbidden();
  return groups;
}

const cleanTargetList = (list, kind) => {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new HttpError(400, `sharedWith.${kind} must be an array`);
  const targets = [];
  for (const target of list) {
    if (typeof target !== "string" || !target.trim() || target.length > MAX_TARGET_LENGTH || target === "NONE") {
      throw new HttpError(400, `Invalid entry in sharedWith.${kind}`);
    }
    if (!targets.includes(target)) targets.push(target);
  }
  return targets;
};

// Keep only the role entries of groups that the secret is shared with. Lenient: used on
// stored data, where a role of a group that was unshared must not survive.
export function rolesForGroups(roles, groups) {
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) return {};
  return Object.fromEntries(
    groups.filter((group) => Object.hasOwn(roles, group)).map((group) => [group, roles[group]])
  );
}

// Validate the share targets of a request. Users and groups must be unique non-empty
// strings, at most MAX_SHARE_TARGETS in all. A group must be one the caller belongs to
// (allowedGroups), or one the secret is already shared with (existingGroups). Roles must
// be "viewer" or "editor", and only roles of the shared groups are kept.
export function normalizeShareTargets(sharedWith, { allowedGroups = [], existingGroups = [] } = {}) {
  const input = sharedWith ?? {};
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "Invalid sharedWith parameter");
  }
  const users = cleanTargetList(input.users, "users");
  const groups = cleanTargetList(input.groups, "groups");
  if (users.length + groups.length > MAX_SHARE_TARGETS) {
    throw new HttpError(400, `Cannot share with more than ${MAX_SHARE_TARGETS} users and groups`);
  }

  const permitted = new Set([...allowedGroups, ...existingGroups]);
  const notPermitted = groups.filter((group) => !permitted.has(group));
  if (notPermitted.length > 0) {
    throw new HttpError(403, `Forbidden: You can only share with groups you belong to (${notPermitted.join(", ")})`);
  }

  if (input.roles !== undefined && input.roles !== null
      && (typeof input.roles !== "object" || Array.isArray(input.roles))) {
    throw new HttpError(400, "sharedWith.roles must be an object");
  }
  const roles = rolesForGroups(input.roles, groups);
  if (Object.values(roles).some((role) => !VALID_ROLES.has(role))) {
    throw new HttpError(400, "Invalid role: must be 'viewer' or 'editor'");
  }
  return { users, groups, roles };
}

const client = jwksClient({
  jwksUri: `https://cognito-idp.${AWS_REGION}.amazonaws.com/${USER_POOL_ID}/.well-known/jwks.json`,
});

const getSigningKey = promisify(client.getSigningKey.bind(client));

export async function verifyToken(token) {
  const decoded = jwt.decode(token, { complete: true });
  if (!decoded?.header?.kid) throw new Error("Invalid token: Missing key ID");
  const key = await getSigningKey(decoded.header.kid);
  return jwt.verify(token, key.getPublicKey(), { algorithms: ["RS256"] });
}

export function formatResponse(statusCode, body, headers = {}) {
  return {
    statusCode,
    body: JSON.stringify(body),
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      ...headers,
    },
  };
}

export function sanitizeString(str) {
  if (typeof str !== 'string') return str;
  return str
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('\\', '&#92;')
    .replaceAll('`', '&#96;');
}

export function sanitizeObject(obj) {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map(item => sanitizeObject(item));
  }

  const sanitized = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'string') {
      sanitized[key] = sanitizeString(value);
    } else if (typeof value === 'object' && value !== null) {
      sanitized[key] = sanitizeObject(value);
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export function parseBody(body) {
  if (!body) throw new Error("No body provided");
  try {
    const parsedBody = JSON.parse(body);
    return sanitizeObject(parsedBody);
  } catch {
    throw new Error("Body is not valid JSON");
  }
}

export function getAuthToken(event) {
  const authHeader = event.headers?.authorization || event.headers?.Authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    throw new Error("Unauthorized: No token provided");
  }
  return authHeader.split(" ")[1];
}