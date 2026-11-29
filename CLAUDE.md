# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

**Read `AGENTS.md` first.** It is the authoritative ruleset for this repo: security and authorization rules, the Lambda request pattern, sharing model, IAM, testing, and the Definition of Done. This file adds commands and the architecture notes that take several files to piece together. It does not repeat those rules.

## Commands

```bash
# Backend tests (Jest, runs serially with coverage thresholds enforced)
cd backend && npm ci && npm test
npx jest --config jest.config.cjs __tests__/get_secret.test.js        # single file
npx jest --config jest.config.cjs -t "should return 401"              # single test by name
# Running a subset still collects coverage, so the global 80% threshold can fail; add --coverage=false when iterating.

# Frontend (Vite, React 19, JSX in .js files)
cd frontend && npm install
npm start          # dev server; needs VITE_* env vars (see below)
npm run build      # outputs to frontend/build/ (gitignored; terraform apply rebuilds it — AGENTS.md is out of date on this)

# Infrastructure
cd terraform/application && terraform init && terraform validate && terraform plan
```

There is no linter and no frontend test runner. `App.test.js` and `setupTests.js` are leftovers from Create React App. CI (`.github/workflows/test.yml`) runs only the backend tests, on Node 24.

## Architecture

### Request and identity flow
Every API route is a Cognito JWT-authorized HTTP API Gateway route that invokes one Lambda, named `RunaVault_<route>`. Each Lambda imports the shared helpers from `/opt/utils.js`, which is the Lambda layer at `backend/layers/nodejs/utils.js`. Handlers still call `getAuthToken` and `verifyToken` themselves. They then read the caller's identity and groups from `event.requestContext.authorizer.jwt.claims`: `sub`, `email`, and `cognito:groups`. API Gateway can deliver `cognito:groups` as a string in several shapes, so handlers such as `get_secret` normalize it before use. Admin-only handlers check whether those groups include `"Admin"`.

Handlers map errors to status codes by matching message text: messages containing "Unauthorized" return 401 and "Forbidden" return 403. Tests depend on this convention.

### Encryption (client-side only)
The backend never sees plaintext. `frontend/src/CryptoUtils.js` exchanges the user's Cognito ID token for Identity Pool credentials and calls KMS `Encrypt` and `Decrypt` directly from the browser. The value stored in the `password` attribute is a JSON string:
`{ encryptedPassword, sharedWith: { users: [{userId, encryptedPassword}], groups: [{groupId, encryptedPassword}] } }`.
Each share gets its own ciphertext, bound by a KMS encryption context:
- owner: `{purpose: "password-manager"}`
- user share: `{userId, purpose}`
- group share: `{groupId, purpose}`

Changing the context or this format breaks decryption of existing data.

### DynamoDB data model
The main table is `RunaVault_passwords` (`terraform/modules/dynamodb.tf`):
- Keys: hash key `user_id` (the owner's `sub`) and range key `site`. The range key is a composite, `site` or `site#subdirectory`. `get_secret` maps the subdirectory `"default"` to an empty one when building this key.
- GSIs: `shared_with_groups-index` and `shared_with_users-index`, used to look up secrets shared with the caller.

Terraform hard-codes table names with the `RunaVault_` prefix, while Lambdas read `TABLE_PREFIX` (default `RunaVault_`). Tests set `RunaVault_Test_`.

### Terraform layout
- `terraform/application/main.tf` is the deployable root. It calls `terraform/modules/` once with the domains, Cognito groups and users.
- `terraform/modules/` is effectively one large module holding all resources.
  - Its nested `lambda/` and `api_gateway/` submodules are the reusable pieces.
  - Each `lambda_<name>.tf` instantiates `modules/lambda` with an inline least-privilege `policy_json` and the attached layer.
  - Routes are registered in the `integrations` map in `api_gateway.tf`.
- Packaging:
  - `modules/lambda` zips `backend/<function_name>/` with `archive_file`. It runs `npm ci --omit=dev` first only if `npm_install = true`.
  - The layer is zipped from `backend/layers/nodejs`. Lambdas run on Node.js 24 arm64.
- Frontend deploy: `terraform apply` runs `npm install && npm run build` in `frontend/`, injecting all `VITE_*` values from Terraform outputs, then runs `aws s3 sync frontend/build` to S3/CloudFront (`frontend.tf`). The env vars are: API endpoint, KMS key ID, region, Cognito client/domain/pool IDs, login/logout URIs, and Identity Pool ID.

### Adding an endpoint
Touch all four places together:
1. `backend/<name>/index.js` and `package.json` (ESM, `export const handler`)
2. `backend/__tests__/<name>.test.js`
3. `terraform/modules/lambda_<name>.tf`
4. the route in `api_gateway.tf`, plus the frontend call

### Test conventions
Follow `backend/__tests__/get_secret.test.js`:
- Set `process.env.TABLE_PREFIX` at the top of the file.
- Mock `/opt/utils.js` with `jest.mock(..., { virtual: true })`.
- Mock AWS clients with `aws-sdk-client-mock`.
- Load the handler with a dynamic `import()` inside `beforeAll`, so the mocks exist before the module loads.

`jest.config.cjs` sets lower per-file coverage thresholds for a few Lambdas. The global threshold is 80%.
