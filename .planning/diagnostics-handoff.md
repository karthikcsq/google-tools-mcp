# Phase 1 diagnostics handoff

Worktree: `.planning/worktrees/diagnostics`  
Branch: `codex/http-v4-diagnostics`  
Status: ready for integration; no commit or push was made.

## Delivered

- CLI bootstrap exits for `--version`, `-v`, help, unknown commands, and invalid command options before configuration, credentials, MCP server, or tool imports. `status` reports the effective transport; stdio returns an explicit non-service/OAuth-not-inspected result.
- `inspectSetup()` now accepts `requiredClients`. Detected but unconfigured clients are informational; a selected required client missing its registration is a doctor failure. `checkClientEntry()` retains its explicit-desired-entry behavior.
- Added a closed upstream-error contract with fixed `code`, `status`, `retryable`, and `reason`. The MCP facade exposes only that contract and a fixed message; it suppresses retry guidance for mutations whose outcome is unknown.
- Preserved auth retry for every tool. Transport retries apply only to the verified read-only catalog/actions, have two bounded exponential attempts with jitter, respect a capped `Retry-After`, and have injected wait/random/clock seams for tests.
- Preserved nested causes across client auth/API-enable handling and Docs/Sheets helper wrappers. Quota/rate-limit 403s remain classifiable instead of being converted to permission errors.
- Removed raw caught error text from public `createDocument` content and seed-state warnings.
- Regenerated `tests/fixtures/mcp-migration-inventory.json` for the two new test files and shifted registration locations.

## Verification

Passed from this worktree using the parent worktree dependencies:

```powershell
node --experimental-vm-modules '..\..\..\node_modules\jest\bin\jest.js' tests\phase1Diagnostics.test.js tests\cliBootstrap.test.js tests\doctorSetupInspection.test.js tests\publicErrorBoundary.test.js tests\createFlowsReadSeeding.test.js tests\mcpServerFacade.test.js tests\legacyAliasAuthRetry.test.js tests\errorsAndLogger.test.js tests\mcpMigrationInventory.test.js --runInBand
```

Result: 9 suites, 146 tests passed. `git diff --check` is clean. Test output includes sandbox warnings when runtime code attempts to read/write the inaccessible default config/log directory; no live configuration or API access occurred.

## Integration notes

- Wire `inspectSetup({ requiredClients })` to the selected-client manifest once the service setup command persists it. Without that wiring, doctor correctly treats installed-but-unconfigured clients as informational.
- `dist/index.js` recognizes `update` so it cannot fall through to stdio, but deliberately does not import the future command module. Replace its temporary unavailable guard when the service-owned `dist/updateCommand.js` is integrated. Integrate `setupCommand.js` in the same dispatcher pass.
- The changed files are confined to the assigned diagnostics/error/CLI/inspection/warning scope plus Docs/Sheets 403 catch paths and their regressions. HTTP defaults, supervisor, setup wizard, handles, Gmail feature behavior, package metadata, changelog, hooks, and shared catalog were not changed.

## PR #171 corrective pass (uncommitted, for root integration)

- `PublicToolError` now retains a private original cause in a `WeakMap`, so a
  safe permission message can still be classified as quota/rate-limit without
  serializing upstream content. Retry hint wrapping preserves that cause.
- Closed Node/undici transport codes (`ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`,
  `EAI_AGAIN`, and related fixed codes) are classified as the existing bounded
  `SERVICE_UNAVAILABLE` / `service-unavailable` contract. Registered reads
  retry them; mutations report the non-retryable `outcome-unknown` result.
- All 18 retry-allowlisted read handlers that directly convert a 403 to a
  safe permission error now retain the original error privately. This covers
  Drive, Docs, Calendar, Tasks, and extras. Mutation-only 403 handlers were
  intentionally left outside the retry catalog.
- Added an authentic `registerAllTools` plus HTTP facade regression. It calls
  real Drive, Docs, and Gmail registrations against mocked Google clients,
  verifies three read attempts for rate limiting and a closed transport, and
  verifies a real Gmail mutation is never retried for either HTTP 503 or
  `ECONNRESET`. Wire responses contain only the fixed error contract.
- Copied the frozen `dist/service/setupManifest.js` contract. Both production
  setup paths supply the profile directory to `registerClients`; direct helper
  calls remain side-effect-free. The writer records only `added`, `replaced`,
  and `unchanged` registrations, persists each success before the next
  adapter, and retains prior selections through a later decline. Doctor now
  reads `http-setup-manifest.json` and supplies `requiredClients`.
- Setup regressions cover no default-config write, a newly declined client not
  becoming required, and a previously selected client retained when it is
  later declined after a different client succeeded. Existing doctor coverage
  verifies the `codex` / `claude` / `ClaudeCode` normalization and detected-
  versus-selected-unavailable distinction.

### Corrective-pass verification

```powershell
npm.cmd test -- --runInBand tests/productionToolDiagnostics.test.js tests/phase1Diagnostics.test.js tests/setupIdempotency.test.js tests/doctorSetupInspection.test.js tests/errorsAndLogger.test.js
```

Result: 5 suites, 136 tests passed. Expected sandbox warnings only: the
default user config/log directory is inaccessible, while test fixtures use
temporary profile directories.

```powershell
npm.cmd test -- --runInBand tests/docsWriteControl.test.js
npm.cmd test -- --runInBand tests/mcpMigrationInventory.test.js
node scripts/inventory-mcp-migration.mjs --write-snapshot tests/fixtures/mcp-migration-inventory.json
git diff --check
```

Results: Docs write-control 7 tests passed; migration inventory 1 test
passed; regenerated inventory reports 160 default tools and no FastMCP or raw
SDK imports; `git diff --check` is clean. Root owns the post-integration full
suite, package gate, publish, and review loop.

## PR #171 review corrections, 2026-09-08 (uncommitted, for root integration)

- `failureForTool()` preserves the bounded `RATE_LIMITED` contract and its
  exponential-backoff message for confirmed 403/429 throttles on mutations.
  `executeRetrySafeTool()` is unchanged, so a mutation still has exactly one
  API attempt.
- Unconfirmed 5xx and closed-transport mutation failures remain non-retryable
  `outcome-unknown`. The fixed message now tells callers to inspect current
  and partial tool state before retrying a multi-step mutation, since an
  earlier step may already have applied.
- Removed `downloadFile` from the whole-tool read retry allowlist. A retryable
  interrupted download now reports non-retryable `outcome-unknown` with a
  local-output/destination warning, without suggesting Google was mutated.
  Confirmed 403/429 throttles retain their rate-limit guidance.
- The production `registerAllTools` HTTP regression exercises real Gmail
  `modifyMessage` and Drive `downloadFile` registrations. It verifies one
  call for Gmail 403/429 throttles, one call for Gmail 503/`ECONNRESET`, and
  one media stream attempt after a Drive stream emits data then resets; the
  destination remains present and response output excludes the private cause.

### Review-correction verification

```powershell
npm.cmd test -- --runInBand tests/productionToolDiagnostics.test.js tests/phase1Diagnostics.test.js tests/errorsAndLogger.test.js
npm.cmd test -- --runInBand tests/mcpMigrationInventory.test.js
node scripts/inventory-mcp-migration.mjs --write-snapshot tests/fixtures/mcp-migration-inventory.json
git diff --check
```

Results: 3 suites, 57 tests passed; migration inventory 1 test passed.
Inventory remains 160 default tools, with no FastMCP or raw SDK imports.
