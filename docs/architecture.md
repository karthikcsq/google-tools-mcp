# How this repo works

Orientation for anyone changing the code. The user-facing guide is the top-level [README](../README.md); this page is about the internals.

## The thing that surprises everyone: `dist/` is the source

Edit the JavaScript ESM files under `dist/` directly. The CLI runs them from source and npm ships them as written. Tests and development scripts stay in the repository.

## Entry point

`dist/index.js` is the `google-tools-mcp` executable. Run `node dist/index.js --help` from a checkout for the supported commands. The setup wizard loads on demand.

## Transports

The default transport is stdio. For the managed HTTP lifecycle, authentication, and environment settings, see [HTTP mode](http-mode.md).

The HTTP path is guarded in `dist/httpAuth.js`, which is also where the non-loopback-plus-no-auth combination is rejected rather than quietly accepted. `dist/httpAuth.js` is now pure helpers only: `checkHttpAuth` is applied once per request by the facade, ahead of routing, so `/healthz`, the MCP endpoint, and the 404 for everything else are gated identically.

Both transports are served by one runtime: the official MCP SDK v2 facade in `dist/mcpServer.js` (`prepareMcpServerFactory` -> `startV2Stdio` / `startV2HttpServer`). There is no runtime flag. The FastMCP/mcp-proxy runtime, the `GOOGLE_MCP_USE_SDK_V2` selector, the `http.createServer` request-guard monkey-patch, `/sse`, `/messages`, `/ping`, and the whole HTTP session lifecycle were removed in the 2026-07-28 cutover. See [http-mode.md](http-mode.md) for the client-facing breaking change.

## Tool registration

`dist/tools/index.js` owns this. Tools are grouped into **13 categories**, each with an `async loader(server)` that dynamically imports its modules:

```
files          documents      spreadsheets   email
email_threads  email_labels   email_settings calendar contacts
forms          slides         tasks          maps
```

Discovery reads the bundled category descriptions and input schemas from `dist/tools/catalog.json`. `GOOGLE_MCP_TOOLS` (`selectCategories`) limits which categories are published. Published schemas pass through `compactInputSchema` in `dist/tools/catalog.js`, which drops the root `$schema` and preserves zod's safe-integer bounds. Calls validate with the original zod schema. `node scripts/tool-catalog.mjs --stats` reports the per-tool token estimate. The first call into each category loads its original validators and handlers. Concurrent calls share the same load. Several categories share modules under `dist/tools/gmail/`, and some load tools from multiple directories.

Category loaders, aliases, and utilities all register through the same local adapter. It records original definitions for help and aliases, then passes a copy to the transport with auth retry and caller-facing error hints. Selected read-only calls can also retry transient upstream failures twice with bounded backoff. An alias invokes its target's original handler so a call gets one retry. The transport establishes request scope in `dist/mcpServer.js`.

## Read-before-edit guards

`dist/readTracker.js` holds a map of `fileId -> { readAt, modifiedTime, content, revisionId }`. `trackRead` fills it, `guardMutation` refuses a write to a file that was never read, and the tracked `revisionId` becomes `WriteControl.requiredRevisionId` on the batchUpdate. There are no MCP sessions, so the map is scoped to a request context (a WeakMap keyed on the context object) rather than to a session id, and cross-call state across requests is an explicit capability instead:

- A successful `readDocument` mints an opaque `readHandle` (`dist/docsHandles.js` -> `dist/readHandles.js`) bound to the credential fingerprint, configured profile, invalidation epoch, file, tab, revision, and a structural fingerprint of the document. The facade returns it as a top-level `readHandle` field on the result, for every `format`.
- Every guarded Docs mutation takes a `readHandle` parameter. Over HTTP it is required: the store validates every binding, and the record's revision — never caller input — becomes `WriteControl.requiredRevisionId`. A stdio connection may omit it and resolve its own connection-pinned last read.
- `dist/readTracker.js` gives each request context its own namespace, so one HTTP request's read can never authorize another's write. Guarded Sheets and Drive mutations validate explicit resource handles over HTTP. See the [contributor guide](../CONTRIBUTING.md#which-surfaces-are-guarded) for the baseline required by each operation. The only non-context namespace left is a single module-level map, reached exclusively by callers running outside any transport (direct unit tests, internal startup code) — the session era's keyed map of namespaces and its `clearSession`/disconnect cleanup are gone, because there is nothing multiplexed through the tracker any more.
- Each handle owns a private editable working copy under `<workspace>/v2-handles/handles/<workspaceId>/`, initialized from a content-addressed immutable baseline under `<workspace>/v2-handles/baselines/` that identical reads share. Cleanup uses the exact paths in each ownership manifest and never deletes a working copy whose contents diverged from its baseline.

Whole-document Markdown replacement can accept a comment-only revision change when the stored and current Drive modification times match and the full Docs responses match apart from the opaque revision ID. Narrow reads cannot establish that equivalence. The replacement pins its first write to the verified revision and chains subsequent writes to the revisions Docs returns.

### Range precision (issue #108)

The guard above is document-scoped: any change anywhere blocks every pending edit. `dist/docsChangePrecision.js` adds the range-scoped layer, reached through `lease.guardTargets(...)` on the lease `beginDocsMutation` returns. Four tools use it — `modifyText`, `batchModifyText`, `deleteRange`, `replaceRangeWithMarkdown`. `findAndReplace`, the whole-body markdown tools, Sheets, and Drive stay document-scoped on purpose, because they have no single range to be precise about.

- Every read stores the **projection** it saw: the flat text of each `textRun` with the real document index of every character, plus a census of tables, table geometry, inline objects, section breaks and tables of contents. It lives in memory alongside the handle's workspace and is reaped with it.
- At write time, revision equality is the fast path — a Docs revision advances on every change, so an unchanged document needs no projection and no re-resolution at all. `deleteRange` (the one writer with no snapshot of its own) probes with a `fields: 'revisionId'` request rather than fetching the body.
- When the revision **did** move, the change is classified against the two projections: `text` (clean edits, each mapped to a document index range), `structural` (tables/images/section breaks appeared, disappeared, resized, or a hunk landed inside one), or `unknown`. `unknown` includes the case where the revision moved but the text and structure look identical — a formatting-only edit is real and cannot be located, so it rejects.
- A **semantic** target (`textToFind`, `afterHeading`/`headingId`) is re-resolved against the exact snapshot that was classified, and proceeds when no change touches its new range. An **explicit** index target gets no exemption: only a change landing strictly after the end of the range leaves its indices provably valid.
- A permitted-despite-change write is **re-armed atomically**: `writeControlFor()` starts returning the classified snapshot's revision in the same step that hands back the re-resolved indices, so a batch can never go out pinned to the stale handle revision, and `complete()` still mints the successor handle from the revision the write itself returns.
- Every rejection names what changed and where (with a bounded unified diff when both projections exist), where confidence ended, and which read workflow recovers (`format='index'`, `diffFromLastRead`).

## Explicit text color on inserted content (issue #14)

Text inserted by this server carries the document's `NORMAL_TEXT` foreground color explicitly, when that named style defines an RGB color; a theme-color-based or undefined `NORMAL_TEXT` default inserts inherit-only text (no error). The lookup lives in `getDefaultTextColor` (`dist/googleDocsApiHelpers.js`), shared by `insertMarkdown`, `modifyText`, `batchModifyText`, `appendText`, `createDocument`'s raw path, and `insertTableWithData`; `findAndReplace` and `createDocumentFromTemplate`'s `replaceAllText` are deliberately excluded because that Docs API request inherits the style of the text it replaces rather than producing style-less text.

## Adding a tool

1. Create the module under the right `dist/tools/<category>/` directory, exporting a `register(server)` (or a named `registerXTools(server)` matching the directory's convention).
2. Wire it into that category's `index.js`, or into the category loader in `dist/tools/index.js` if the directory has no index. Regenerate the catalog with `node scripts/tool-catalog.mjs`.
3. Add a test under `tests/`.
4. Update the tool counts in the README. They have drifted before, see [issue #72](https://github.com/karthikcsq/google-tools-mcp/issues/72).

Mind the startup cost: a new top-level import is paid by every user on every launch. See [startup-performance.md](startup-performance.md).

## Auth and config

`dist/config.js` exports the snapshotted `getConfigDir`; `dist/auth.js` exports
`getTokenPath`, `SCOPES`, `authorize`, and `runAuthFlow`.

The startup config loader reads the user `.env` first, then `cwd/.env`, then
the package-root `.env`; defined process environment values, including empty
strings, win over every file. `GOOGLE_MCP_PROFILE` is read only from the real
environment, then the resulting config directory remains fixed for the process.

Persistent user files live in `~/.config/google-tools-mcp/`:

- `.env` — `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, written by the setup wizard
- `token.json` — the refresh token and granted scopes
- `credentials.json` — alternative credential source, supported instead of `.env`

Auth is deferred. The server starts and completes its MCP handshake without touching Google; the first tool call triggers `authorize()` to refresh a saved grant. Only the auth and setup commands start interactive consent. Google API methods check the recorded grant against their accepted scopes and reload saved credentials once on a miss. A missing permission returns `MISSING_SCOPE` with its incremental auth command. This is deliberate, since the handshake races a fixed 30 second client timeout.

## Dependencies

`@modelcontextprotocol/server` and `@modelcontextprotocol/node` (both pinned exactly at `2.0.0`; the MCP SDK v2 the facade wraps), `hono`, the per-API `@googleapis/*` packages (`docs`, `drive`, `sheets`, `script`, `gmail`, `calendar`, `people`, `forms`, `slides`, `tasks`, `serviceusage`), `google-auth-library`, `zod` for schemas, `@clack/prompts` + `chalk` for the wizard, and `markdown-it` / `diff` / `mammoth` / `pdf-parse` for document conversion.

Top-level imports dominate startup cost. The umbrella `googleapis` package used to be about 80% of it and was replaced by the per-API packages in #71. Before adding anything at the top level, read [startup-performance.md](startup-performance.md).

## Tests

Jest discovers ESM suites under `tests/`. Each suite gets temporary config and workspace directories.

```bash
npm test              # node --experimental-vm-modules .../jest.js
npm run test:ci       # same, with --ci --coverage
```

The `--experimental-vm-modules` flag is required. A bare `npx jest` fails on `import` syntax.

## Running a single tool locally

```bash
npm run local:tool
```

`scripts/call-local-tool.js` invokes a tool directly against `dist/tools/index.js`, no MCP client involved. Useful for iterating on one tool without restarting a client.

## Running the whole server from a clone

```bash
npm ci
npm start        # equivalent to: node dist/index.js
```

Do **not** use `npx .` for this. Passing a path to npx creates a `file:` dependency, which npm links rather than copies, leaving a junction in the npx cache that points back at your clone. On Windows a later recursive delete follows that junction into the working tree. Use `npm start` or `node dist/index.js`.

## Releasing

See [RELEASING.md](../RELEASING.md). Publishing runs through `.github/workflows/publish.yml`, triggered by pushing a `v*` tag whose commit is on `main`. Nothing else publishes, and there is no approval step.
