# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]
### Changed
- **SonarCloud analysis runs in CI** — `sonarcloud.yml` now checks out the repository, runs the backend tests and uploads Jest coverage using `SonarSource/sonarqube-scan-action` (the deprecated `sonarcloud-github-action` is removed). The project key is `RunaVault_RunaVault`. Automatic Analysis must be disabled for the project in SonarCloud
- **CI hardening** — GitHub Actions are pinned to commit SHAs and backend dependencies are installed with `npm ci --ignore-scripts`
- **Frontend refactors** — shared row rendering, secret preparation and decryption lookup in `SecretsTab`; shared `ValidatedInput` for login and password forms; shared `putShareItem` in `share_directory`. No behavior change intended
- **SonarCloud findings resolved** — Lambda handlers (`create_secret`, `edit_secret`, `get_secret`, `share_directory`, `edit_users`, `list_*`) and the larger frontend components (`LoginForm`, `App`, `AdminPanel`, `SecretsTab`, `BackgroundAnimation`) are split into smaller helpers with no intended behavior change. Cognito pagination is requested page by page without `await` in loops; `share_directory` processes secrets in parallel; per-recipient KMS encryption runs in parallel (ciphertext format unchanged)
- **Sonar rule exclusions** — `javascript:S6859` is ignored for `backend/*/index.js` (Lambda layers must be imported from `/opt/utils.js`) and `terraform:S6258` for `terraform/modules/frontend.tf` (logging the log bucket is circular; CloudFront logging stays off for cost)
- **Accessibility** — copy cells, the directory toggle and the MFA secret code are real `<button>` elements; form labels are associated with their react-select inputs; button colors meet WCAG AA contrast (red `#d32f2f`, green `#2e7d32`, dark text on the orange edit button)
- **Clipboard** — copying uses only the async Clipboard API (available in the HTTPS/localhost contexts RunaVault runs in); the deprecated `document.execCommand` fallback is removed
- **Duplicate CSS selectors merged** in `App.css` without changing the cascade
- **Architecture diagram** in README is now a Mermaid diagram covering every AWS component and the encryption flow

### Fixed
- **Copy to clipboard** — failures are reported instead of always showing "Copied!", and the fallback no longer leaves the copied value in a hidden textarea
- **Keyboard access** — copy cells, directory headers and the MFA secret code can be used with Tab and Enter/Space; the Share Directory button keeps working from the keyboard

### Security
- **S3 HTTPS-only access** — the frontend and logging buckets deny requests where `aws:SecureTransport` is false
- **No tokens in browser logs** — the login flow no longer logs Cognito responses (which contain ID, access and refresh tokens), and the share-directory response is no longer logged
- **Password generator** uses `crypto.getRandomValues` with rejection sampling instead of `Math.random`
- **Tests** for `cognito:groups` claim parsing in `get_secret` and for conditional writes of new share items in `share_directory`
- **Security audit fixes** (findings of a full audit with the Cloudflare security-audit skill):
  - **Sharing into groups** — `create_secret`, `edit_secret` and `share_directory` accept only groups that the caller belongs to (or, for the owner's edit, groups the secret is already shared with). Requests that name another group return `403`
  - **Editor role** — an editor role counts only while the secret is still shared with that group, and roles of unshared groups are removed when a secret is saved. The edit form no longer keeps the role of a group that was removed
  - **Editors** can change a secret's content but no longer its sharing, roles or favorite flag; the backend keeps the stored values
  - **`edit_secret`** edits exactly the secret named by `site` (`site[#subdirectory]#password_id`), not every secret whose key starts with it, and writes the change in one DynamoDB transaction, so a failed edit can no longer delete the secret. Each write is conditioned on the version that was read: a concurrent change returns `409`, a throttled transaction `429`
  - **Current membership** — `get_secret`, `list_secrets`, `edit_secret`, `create_secret` and `share_directory` read the caller's groups and account state from Cognito (`AdminGetUser`, `AdminListGroupsForUser`) instead of the token claim, so removed or disabled users lose access at once. Disabled accounts get `403`
  - **`get_secret`** accepts `user_id` (owner) and `password_id` to name a group-shared secret, and returns `409` when more than one shared secret matches the site name instead of returning the first
  - **Limits** — at most 50 share targets per request (unique, non-empty strings; `NONE` is reserved), 50 tags, and bounded sizes for site, username and password payload. `share_directory` refuses a share that takes any secret of the directory past 50 targets, before writing anything, and writes one secret at a time. `create_secret` rejects `#` in `site` and `subdirectory`, which would be read as a key separator
  - **`delete_group`** deletes the group in Cognito, then removes its shares and its role from the other items of each secret, so a new group with the same name inherits nothing. Deleting the group again finishes a cleanup that failed. `create_group` removes shares left by a deleted group of the same name before creating it, returns `409` for a group that exists, and refuses the reserved name `NONE`. `share_directory` no longer gives a newly added group a role stored for an earlier group of that name
  - **Admin only** — `list_groups` and `list_user_groups` require the Admin group. Every admin endpoint checks Admin membership in Cognito (`requireAdmin`), not only in the token
  - **Cognito throttling** — membership lookups retry up to 5 times and then return `429`, not `500`
  - **Lambda layer** lists `@aws-sdk/client-cognito-identity-provider` and `@aws-sdk/client-dynamodb`, which its code imports
  - **Password change** signs out every session (`GlobalSignOut`), so a stolen refresh token stops working
  - **Cognito** — the app client allows only the authorization code flow (implicit flow removed), sets `prevent_user_existence_errors = "ENABLED"`, and the identity pool checks tokens on the server (`server_side_token_check = true`)
  - **API throttling** — the API Gateway stage limits every route (`throttling_burst_limit` 100, `throttling_rate_limit` 50 per second; variables of the `api_gateway` module)

## [1.1.0] - 2026-07-05
### Added
- **Password strength indicator** in the Create Secret form — color-coded bar and label (Weak / Fair / Good / Strong) that updates as you type
- **Existing tags dropdown** in the Create Secret form — tags already used across your secrets appear as suggestions in the tag selector
- **Lambda layer auto-build** — `npm ci --omit=dev` now runs automatically before packaging the shared Node.js layer, triggered by changes to `package-lock.json`
- **Lambda npm install support** — lambda module gained an optional `npm_install` flag; enabled for `create_secret` which bundles `uuid` as a local dependency

### Changed
- **API Gateway HTTP methods** updated to proper REST semantics:
  - `delete_secret` → `DELETE`
  - `edit_secret` → `PUT`
  - `edit_users` → `PUT`
  - `delete_group` → `DELETE`
  - `remove_user_from_groups` → `DELETE`
  - `list_user_groups` → `GET` (parameters moved to query string)
  - `get_secret` remains `POST` (complex body required)
- **CloudFront + S3 integration migrated from OAI to OAC** (Origin Access Control) — more secure SigV4-signed requests; removed CORS-S3Origin request policy which broke OAC signing
- **S3 frontend bucket** now uses the RunaVault CMK explicitly (instead of the default `aws/s3` key) so CloudFront OAC can be granted `kms:Decrypt` access
- **CloudFront logging** migrated from legacy ACL-based delivery to bucket policy with `delivery.logs.amazonaws.com` service principal — compatible with modern S3 bucket ownership defaults
- **CloudWatch log group name** for API Gateway sanitised to strip `$` from stage name (`$default` → `default`) which was invalid in log group names
- **Migrated frontend build tooling from Create React App to Vite** — replaced unmaintained `react-scripts` 5.0.1 (last updated April 2022) with Vite 6 + `@vitejs/plugin-react`. Production build time reduced from ~45s to under 2s. All `REACT_APP_*` environment variables renamed to `VITE_*` prefix across source files and Terraform; `index.html` moved to project root per Vite convention

### Fixed
- **Password reset for unconfirmed users** — `AdminResetUserPasswordCommand` fails for users in `FORCE_CHANGE_PASSWORD` state; now uses `AdminCreateUser` with `MessageAction: RESEND` which re-sends the invite email with a fresh temporary password. Email is extracted from user attributes so UUID subs don't cause "Username should be an email" errors
- **`create_secret` Lambda serialization error** — `password` field arriving as a parsed JS object was passed directly into DynamoDB's `S` (string) type, causing `SerializationException`. Now always serialised to a JSON string before storage
- **`list_user_groups` Lambda** updated to read `username` and `listAllUsers` from query string parameters after the endpoint was changed to `GET`, with body fallback for test compatibility
- **Terraform dependency cycle** between S3 bucket policy and CloudFront distribution resolved by constructing the distribution ARN from its `id` attribute rather than referencing `.arn` directly
- **Jest test failures** — updated `edit_users` and `list_user_groups` tests to match new Lambda logic; fixed `jwks-rsa` and `jsonwebtoken` mock resolution by adding `moduleNameMapper` entries in jest config; fixed `uuid` resolution for `create_secret` tests

### Security
- **KMS key policy** — added `kms:Decrypt` grant for `cloudfront.amazonaws.com` scoped to the specific distribution ARN, required for CloudFront OAC to serve KMS-encrypted S3 objects
- **`edit_users` Lambda IAM policy** — added `cognito-idp:AdminGetUser` and `cognito-idp:AdminCreateUser` permissions required for the improved password reset flow
- **`Access-Control-Allow-Origin`** in API responses remains `*` — tracked for future tightening to the frontend domain

## [1.0.2] - 2025-09-30
### Changed
- Fixed sonar findings
- Updated vulnerable packages in package-lock.json
- Added terraform CI tests

## [1.0.1] - 2025-06-01
### Changed
- Fixed lambda logging to remove unnessesary console.log
- Added CONTRIBUTION.md file

### Fixed
- Fixed an error when you create and share a secret

## [1.0.0] - 2025-05-11
### Added
- First release 

---

### Changelog Guidelines:
1. Group changes by type (Added, Changed, Deprecated, Removed, Fixed, Security)
2. List versions in reverse chronological order (newest first)
3. Include dates for each version in [YYYY-MM-DD] format
4. Use semantic versioning (MAJOR.MINOR.PATCH)
5. Keep an Unreleased section for upcoming changes
6. Mention breaking changes clearly
7. Link to relevant issues/PRs when possible

