# Contributing

The rules on this page are the ones a new contributor cannot infer from reading one file. How the repo is laid out (why `dist/` is the source, the entry point, transports, tool registration, how to add a tool) is in [docs/architecture.md](docs/architecture.md), and this page links there instead of repeating it. If a fact already lives in the README or under `docs/`, link it; the repo keeps one canonical copy of each fact ([docs/README.md](docs/README.md)).

## Start here

- `dist/*.js` is hand-edited plain JavaScript and is what ships. There is no build, no TypeScript, no lint or typecheck script. See [docs/architecture.md](docs/architecture.md#the-thing-that-surprises-everyone-dist-is-the-source).
- Adding a tool: follow [docs/architecture.md, "Adding a tool"](docs/architecture.md#adding-a-tool). Register through the normal path so the tool gets auth retry and error hints for free, add a test under `tests/`, and update the README tool counts.
- Anything that touches startup imports: read [docs/startup-performance.md](docs/startup-performance.md) first.

```bash
npm ci
npm test
```

## Read before write

### What the guard is

`dist/readTracker.js` keeps a map of `fileId -> { readAt, modifiedTime, content, revisionId }`. Every read tool calls `trackRead`; every mutating tool calls `guardMutation` before its first side effect. `guardMutation` throws a caller-visible error when the file was never read in this scope, when a previous write marked it `requiresReread`, or when Drive's `modifiedTime` moved since the read (with a unified diff and rebase instructions when the entry holds a content snapshot and the tool passed a `contentFetcher`). The tracked `revisionId` becomes `WriteControl.requiredRevisionId` on the Docs batchUpdate, so Google itself refuses a write against a revision that moved.

After the write, settle the tracker:

- `trackMutation(fileId, newRevisionId)` after a body write, with the revision the API echoed back, so the next write in the same scope is re-armed rather than unguarded.
- `refreshRevision(fileId, revisionId)` after an operation that advances the Docs revision without touching the body. The Drive comment tools are the known case (`dist/tools/docs/comments/trackedRevision.js`); their `modifiedTime` does not move, so the external-change check passes and the next write would go out pinned to the pre-comment revision.
- `requireRereadBeforeMutation(fileId, reason)` after a write whose resulting revision cannot be learned (the Apps Script path in `dist/tools/docs/insertImage.js`). Clearing the revision would send the next write out unguarded; this blocks it until a fresh read.

### Which surfaces are guarded

- **Google Docs mutations** open a lease with `beginDocsMutation` in `dist/docsHandles.js` and pass their `guardMutation` call as `legacyGuard`. This is every body-writing Docs tool: `modifyText`, `batchModifyText`, `deleteRange`, `findAndReplace`, `appendText`, `appendMarkdown`, `replaceDocumentWithMarkdown`, `replaceRangeWithMarkdown`, `insertTable`, `insertTableWithData`, `insertPageBreak`, `insertImage`, `addTab`, `renameTab`, and `applyParagraphStyle`. `insertImage` takes its lease before the Drive upload, so a rejected call uploads nothing (`tests/insertImageGuardBeforeUpload.test.js`).
- **Sheets**: value writes (`writeSpreadsheet`, `batchWrite`, `clearRange`) use `dist/resourceHandles.js` to validate an explicit bounded value/formula baseline before their first API write. Structure-changing/destructive tools use a separate `getSpreadsheetInfo` structure baseline that includes chart/table identity and range. `deleteSheet` and `deleteColumns` additionally require `valueReadHandle` from `readSpreadsheet` covering all deleted cells across the current full grid height; both handles are consumed without successors and the response reports the observed remaining structure. `formatCells`, `copyFormatting`, and `setDropdownValidation` use a bounded `readCellFormat` format/validation baseline; a `deleteTable(deleteData: true)` call uses the bounded value baseline for the table's actual cleared cells. `setColumnWidths` and `autoResizeColumns` require pixel widths from `readCellFormat` for every target column, including every grid column when the range is omitted. Direct no-context callers retain the tracker fallback.
- **Drive**: `deleteFile` validates the `getFileInfo` metadata baseline before its first delete/trash API call. Direct no-context callers retain `guardMutation` with `skipExternalCheck`.

On modern transports, `createTable`, `renameSheet`, `freezeRowsAndColumns`, `groupRows`, `ungroupAllRows`, and `updateTableRange` require a structure handle from `getSpreadsheetInfo`. Its successor shows the updated titles, freeze counts, row groups, and table ranges.

Modern Sheets and Drive calls require explicit resource handles. A resource mutation is guarded before its first side effect, including batches and destructive operations; no metadata-only handle can authorize a spreadsheet value write.

### Additive Sheets exemptions

The Sheets registry exempts `appendRows` and `appendTableRows` because `INSERT_ROWS` shifts rows below the insertion. `addSheet` and `duplicateSheet` create tabs, `insertChart` creates a chart, and `addConditionalFormatting` inserts a rule. Table creation requires a structure handle because it can change existing headers, formatting and validation.

### How read handles differ from the tracker

The tracker is in-process state with no owner. On the SDK v2 runtime it is scoped to the request context (a `WeakMap` in `dist/readTracker.js`), so an HTTP request's read dies with the request and can never authorize another request's write. The one exception is the no-context namespace, reached only by callers outside any transport: direct unit tests and startup code. That is why a unit test can call a tool's `execute()` directly, `trackRead` first, and see the legacy path.

A read handle is an explicit capability. A successful `readDocument` calls `mintDocsReadHandle`, which issues a record in the store from `dist/readHandles.js` bound to the principal fingerprint, configured profile, runtime epoch, file, tab, revision, and a structural fingerprint of the document (`computeStructuralFingerprint` in `dist/handleRuntime.js`). It expires in under 24 hours (`DEFAULT_HANDLE_TTL_MS`, `MAX_HANDLE_TTL_MS`), and a successful write consumes it and mints a successor bound to the new revision. `beginDocsMutation` decides which guard is in force: with no request context it runs `legacyGuard` and returns a lease over the tracker; with one, it validates the handle (HTTP must pass `readHandle`; a stdio connection may resolve its own connection-pinned last read) and the `WriteControl` value comes from the validated record, never from caller input. `expectedRevisionId` is an assertion that must agree with the record; it authorizes nothing.

The range-scoped layer on top of this (`lease.guardTargets`) is described in [docs/architecture.md, "Range precision"](docs/architecture.md#range-precision-issue-108). The client-facing contract is in [docs/http-mode.md](docs/http-mode.md#the-readhandle-contract-on-http).

Docs file inputs must validate the HTTP handle's private workspace path before opening the file. Stdio callers may supply a local draft. Whole-document writes that accept comment-only revision moves must compare the complete projection and Drive timestamp before changing the pinned revision.

When you add a Docs mutation:

1. Declare `readHandle: ReadHandleParameter` (from `dist/docsHandles.js`) in the schema.
2. Open the lease with `beginDocsMutation(documentId, { tabId, readHandle, expectedRevisionId, legacyGuard })` before any side effect. A tool that rewrites body text passes `legacyGuard: docsContentGuard(docs, documentId)` (`dist/tools/docs/contentGuard.js`), so a legacy conflict comes back with a markdown diff.
3. Perform the write through `lease.write(perform, extractRevision)`, which hands `perform` the authorized `WriteControl` and settles the lease from the outcome (`complete` on success, `fail` on a thrown write).
4. Call `lease.abort()` when the tool decides not to write after taking the lease (a `dryRun`, a range that fails validation), and `lease.requireReread()` when the write's resulting revision cannot be observed. Leaving a lease unsettled leaves the handle `reserved` and the caller's corrected retry is rejected as an in-flight mutation.
5. Add the tool to `tests/mutatingDocsToolsWriteControl.test.js` or a sibling suite so it is proven to reject an unread document and to send the tracked revision as `WriteControl`.

## Seeding after create or copy

Any tool that creates or copies a file the guard covers must seed read state on success, so that create-then-write works without an intervening read. This was the #87 gap that PR [#135](https://github.com/karthikcsq/google-tools-mcp/pull/135) closed: `createDocument` and `createFromTemplate` seeded, `createSpreadsheet` and `copyFile` never had, and the most obvious workflow those Sheets tools have ("create a spreadsheet, write to it") was rejected with "has not been read in this session" for the entire life of the feature while every unit test passed. Nothing in the repo said seeding was a requirement. This section is that sentence.

The rule is **trustworthy or not at all**: seed exactly what a real read of that file would have recorded, and nothing when you cannot.

- **Docs** (`dist/tools/drive/createDocument.js`, `createFromTemplate.js`, and the Docs branch of `copyFile.js`): fetch the document back with `documents.get`, then `trackRead` with the rendered markdown and the fetched `revisionId`, and `mintDocsReadHandle` with the same content. Fetch rather than trusting your own inputs, so the seeded snapshot matches what `readDocument` would have returned, including any partial state a warned-but-continued content step left behind.
- **Sheets** (`createSpreadsheet.js`, the Sheets branch of `copyFile.js`): fetch a real bounded Sheets baseline after creation/copy. It includes Drive version, sheet identity, values, and formulas, then seeds the legacy tracker and mints a value handle only when that fetch succeeds. An empty new spreadsheet verifies its actual default grid and seeds up to 100,000 blank cells, so a normal multi-cell first write is in scope. A copy remains limited to the observed range. A failed `initialData` write is always unseeded, even if the file itself was created successfully.
- **Binary and other Drive copies**: not seeded. `copyFile` has no content snapshot for a binary destination, and `deleteFile` is guarded, so claiming a read there would weaken that guard.
- **A partial result**: not seeded. `createFromTemplate` seeds only when every replacement applied; a failed replacement leaves the document unseeded and says so in the result.
- **A failed seed**: warn and leave the file unseeded. The file already exists, so the tool must not throw and hide it. The next mutation fails closed with "read it first", which is the correct outcome.

Why a false seed is worse than a rejection: a rejection is loud, and the caller's recovery is one `readDocument` or `readSpreadsheet` call. A seed that claims a read which never happened, or records content or a revision the file does not actually have, turns that loud rejection into a silent overwrite, or into a write pinned to a revision that is guaranteed to conflict. The whole guard exists to make the second thing impossible, and a convenience seed that lies defeats it for every caller.

Tests: `tests/createAndCopyReadSeeding.test.js` and `tests/createFlowsReadSeeding.test.js` pin the seeded and deliberately unseeded cases. A new creating or copying tool gets a case in one of them.

## Working copies

`readDocument` with `format='markdown'` writes what it read to a local file, and `replaceDocumentWithMarkdown` accepts that file back through `filePath`. The user-facing description is in the README under [Local Working Copies](README.md#local-working-copies). The contributor-facing facts:

**Two layers, one directory.** Everything lives under `getWorkspaceDir()` in `dist/workspace.js` (the OS temp dir, `google-tools-mcp-<user>`, or `GOOGLE_MCP_WORKSPACE_DIR` when set), created 0700 and lstat-checked on every write. Off the v2 runtime (unit tests, direct callers) the copy is the legacy shared mirror at `getWorkspacePath(documentId, tabId)`, one file per document and tab, written by `writeWorkspaceFile`. On the runtime, each handle owns a private editable copy under `<workspace>/v2-handles/handles/<workspaceId>/content.md`, copied from a content-addressed immutable baseline under `<workspace>/v2-handles/baselines/` that identical reads share (`createHandleWorkspace` in `dist/handleRuntime.js`). Copies are never linked or shared: handle A's edits must never appear in B's file.

**Which copy is canonical.** The Google document is. The working copy is a convenience for edit-then-push, and the handle's revision, not the file, is what authorizes a write. The bytes written are always the rich markdown (`docsJsonToMarkdown` with no `plainMarkdown`), never the plain variant, so a push from the file cannot silently drop colors and formatting.

**Rewrite.** `replaceDocumentWithMarkdown` mirrors an inline push into the legacy shared copy only after the Docs write succeeded, so the mirror always holds the last content that actually landed. A failure after the delete writes the markdown being pushed to a separate `<base>.recovery-<stamp>.md` file, never over the mirror. On the v2 runtime the handle that authorized the write is consumed, and the successor handle's workspace starts empty on purpose: the post-write revision is known, the post-write content is not, and seeding it with pre-write content would hand the caller a copy that reverts their own edit. Re-read to refill it.

**Staleness.** Document staleness is the guard's job (revision and handle validation above). Local staleness is `backupIfLocallyModified` in `dist/workspace.js`: before any overwrite of an editable file, if its content is not what this process last wrote there (or there is no record, because this is the first write or the process restarted), the current bytes are copied to `<path>.bak` and the read reports it (issue #122). The overwrite still proceeds; recovery is from the `.bak`. `writeLocalFile=false` on `readDocument` skips the mirror write for a staleness check that must not touch it.

**Cleanup and retention.** `cleanupHandleWorkspaces` runs on every mint and at shutdown, never on a timer, and removes only the exact paths recorded in each workspace's ownership manifest, never a glob. A workspace whose editable file diverged from its baseline hash is dirty: it is retained, reported in the shutdown log, and never deleted. A baseline is removed when its last referencing workspace is gone. The store side (`dist/readHandles.js`) keeps a failed write's dirty workspace for recovery instead of reclaiming it. Nothing in `dist/workspace.js` removes legacy mirrors or `.bak` files.

## The error boundary

`dist/errors.js` is the boundary between what a caller sees and what stays on the server.

- `publicError(message)` (and its alias `UserError`) marks a message as safe for an MCP caller. The message is frozen at construction.
- `wrapOperationError(operation, cause, { code, status })` is for everything else. The caller sees `The <operation> operation failed.`; the cause is kept privately in a `WeakMap` for server-side logging.
- `getApiErrorDetail(error)` returns the structured `error.response.data.error.message` a googleapis client attaches to a rejected request. Only the transport formatter may expose that field, after matching a recognized sentence. Public and recovery errors contain server-authored guidance. Pass the caught API error as their private cause to retain its status, recognized reason codes and structural field names. A `null` result means fall through to `wrapOperationError`, not to `error.message`.
- `redactDiagnostic(value)` produces the bounded, secret-redacted shape used for logs and persisted diagnostics.

The rule: **caught error text never reaches a caller-visible error or a persisted diagnostic.** Do not interpolate `error.message` into `publicError`, `UserError`, a `warnings` field, or anything written to disk. The redactor removes registered secrets and labeled credential patterns; it cannot recognize a filesystem path, a resolved host, or a project number as sensitive, so the only way those stay server-side is never to put them in a public string in the first place.

The shape every catch block in `dist/tools/` follows (`dist/tools/drive/copyFile.js` is a clean example): rethrow when `isPublicError(error)`, `log.error` the caught text server-side, preserve the private cause when mapping known statuses to fixed sentences (for example, `publicError(message, error)`), and `wrapOperationError` for the rest. `toolError(error, operation, { 404: '...' })` in `dist/tools/toolErrors.js` does the last two steps, so a tool's catch block is the rethrow, its literal-label `log.error`, and `throw toolError(...)`. `tests/publicErrorBoundary.test.js` pins the rule with a path-shaped diagnostic; a new catch block that maps errors gets a case there.

Regenerate the discovery catalog with `node scripts/tool-catalog.mjs` after changing category tool names, descriptions or input schemas. The entrypoint tests check it against the handler definitions.

## Tool metadata

Lead overlapping tool descriptions with the use case that distinguishes them and name the sibling for the alternative. Every client loads every description and schema before its first call, so describe a parameter only when its name, type, enum and default do not already say it, and check `node scripts/tool-catalog.mjs --stats` after metadata changes. Declare MCP annotations on each tool definition. Reads set `readOnlyHint`. Writes declare whether they can overwrite or remove data and whether repeating the same call has additional effects. Multi-action tools cover the most consequential supported action. Set `openWorldHint` for external services. Sheets writes use the additive-exemption registry.

Regenerate the lazy catalog with `node scripts/tool-catalog.mjs` after editing tool metadata.

## Running the tests

```bash
npm test              # node --experimental-vm-modules node_modules/jest/bin/jest.js
npm run test:ci       # same, with --ci --coverage
```

`--experimental-vm-modules` is required; a bare `npx jest` fails on `import` syntax. Config is `jest.config.js` (`testTimeout` is 30s because four suites dynamically import all 12 tool categories).

The `broker` Jest project runs the agent-test integration, runtime and offline backend suites one file at a time, in a separate runner phase from the parallel suites (Jest runs the two runners one after the other). These tests launch real processes whose startup, discovery and cancellation deadlines can expire when Jest saturates a Windows host. Include new suites that exercise those deadlines in `brokerSuites` in `jest.config.js`.

CI runs the full suite across three Jest shards per Windows Node version and two shards on Ubuntu Node 20 and 24. Ubuntu Node 22 runs three shards with Babel coverage. Jest assigns whole suite files to shards and keeps the serial broker runner within each shard. The `coverage` job merges the three Ubuntu Node 22 reports with `scripts/merge-coverage.mjs` and uploads `coverage-report`. The `consumer` job packs the tarball and installs it into a fresh directory on Ubuntu and Windows, in parallel with the tests.

Babel gives each shard the same instrumented branch locations, so merging their hit counts reproduces the full-run report. At 4.0.2 the unsharded run on `main` and the merged shards both report 71.32% statements, 61.56% branches, 82% functions and 73.10% lines.

Tests that launch real processes spend most of their time waiting on them. When such cases are independent, mark them `test.concurrent` and give each its own temp directory, profile, port and cleanup (see `tests/remoteAuth.test.js` and `tests/agentTestRuntime.test.js`); hooks such as `afterEach` do not wrap concurrent bodies, so a shared cleanup belongs in `afterAll`. A case that picks a port by closing a probe listener before its child binds it stays serial: Jest runs a block's concurrent cases as one group, so a serial case never races their port-0 listeners (`tests/httpOperations.test.js`). A child process that does not need the host's tools gets `PATH: ''`, so setup and doctor code paths do not launch the installed `npm`, `claude` or `codex`.

**Read the `Test Suites:` line, not `Tests:`.** A suite that fails to link, most often `SyntaxError: The requested module './x.js' does not provide an export named 'y'` after a `jest.unstable_mockModule` factory stopped exporting a name the module under test now imports, counts as a failed suite while registering zero failed tests. `Tests:` alone can read fully green for a broken run. Both lines go in a PR description, verbatim. A fully green run looks like:

```
Test Suites: 119 passed, 119 total
Tests:       4 skipped, 1752 passed, 1756 total
```

Mocking pattern: `jest.unstable_mockModule('../dist/x.js', factory)` before the `await import()` of the module under test, and the factory must export every name the real module's importers use.

The migration guard checks for retired MCP APIs. Run `node scripts/inventory-mcp-migration.mjs` for file and line diagnostics. Tool registration and transport tests check the catalog clients receive.

## Changelog and version

Every merged pull request adds its own entry at the top of `CHANGELOG.md` with its own semantic version (bump rules are at the top of that file) and moves `package.json` to that version in the same PR:

```powershell
npm.cmd --no-git-tag-version version X.Y.Z
```

The version at the top of the changelog, the version in `package.json`, and the next tag are always the same number. Not every version is tagged. The full flow, including what the publish workflow checks, is in [RELEASING.md, "Release a version"](RELEASING.md#release-a-version).

## Live testing

Use the canonical [live-testing skill](.agents/skills/live-testing/SKILL.md) for both regression smoke and source-blind interactive MCP sessions. It documents the evidence required for an agent-usability result, including the rule that static `live-coverage` inventory is scenario presence rather than measured API coverage. The code-enforced live safety boundary remains in `scripts/live-smoke/guard.mjs`: never weaken or route around it.
