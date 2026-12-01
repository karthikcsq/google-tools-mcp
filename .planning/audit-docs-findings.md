# Documentation and behaviour issue audit, 2026-09-07

## Scope and evidence boundary

This is a read-only audit of issues [#136](https://github.com/karthikcsq/google-tools-mcp/issues/136), [#137](https://github.com/karthikcsq/google-tools-mcp/issues/137), [#145](https://github.com/karthikcsq/google-tools-mcp/issues/145), [#149](https://github.com/karthikcsq/google-tools-mcp/issues/149) through [#153](https://github.com/karthikcsq/google-tools-mcp/issues/153), and [#156](https://github.com/karthikcsq/google-tools-mcp/issues/156) through [#159](https://github.com/karthikcsq/google-tools-mcp/issues/159).

The issue bodies and comments came from `.planning/audit-open-issues-2026-09-07.json`. The audit did not re-query GitHub, touch a Google account, or mutate runtime configuration. All state claims below therefore mean “present in the supplied 2026-09-07 open-issue snapshot and in this checkout at `9b3ea0b`,” rather than a later live GitHub state.

Read-only validation passed:

- `npm.cmd test -- --runInBand tests/markdownTransformer.test.js tests/guardMutationPhantomStaleness.test.js tests/readHandleIntegration.test.js tests/helpers.test.js`
- 4 suites, 166 tests passed. The test process reported denied access to the user-level config/log directory, but the suites use their own fixtures and completed successfully.

## Disposition overview

| Issue | Disposition | Recommended next step |
| --- | --- | --- |
| [#136](https://github.com/karthikcsq/google-tools-mcp/issues/136) | Re-scope before code | Do not add a broad “metadata ordering” guard. The observable cases in the issue are either already handled or normal comment activity. |
| [#137](https://github.com/karthikcsq/google-tools-mcp/issues/137) | Open, valid | Isolate the legacy persistent workspace path per read while preserving dirty-copy recovery. |
| [#145](https://github.com/karthikcsq/google-tools-mcp/issues/145) | Open, valid | Add conservative comment-aware diagnostics for legacy writes and snapshot-based re-arming for target-less handle writes. |
| Historical [#144](https://github.com/karthikcsq/google-tools-mcp/issues/144) discussion | Conditional legacy race; fold into #145 | The current comment revision refresh is correct for its ordinary case, but must prove the body projection unchanged before it re-arms a legacy write. |
| [#149](https://github.com/karthikcsq/google-tools-mcp/issues/149) | Functionally resolved | Close after confirming the warning contract is the intended resolution. Add a standalone-comment regression only if closing requires an issue-specific test. |
| [#150](https://github.com/karthikcsq/google-tools-mcp/issues/150) | Open, valid | Reject non-absolute or invalid hyperlink targets before applying Docs link styling, while retaining link text and returning a warning. |
| [#151](https://github.com/karthikcsq/google-tools-mcp/issues/151) | Open, valid | Map Markdown line breaks to Docs soft returns and export them as Markdown hard breaks for a stable round trip. |
| [#152](https://github.com/karthikcsq/google-tools-mcp/issues/152) | Open, valid | Expose the existing match-discovery machinery as a read-only tool instead of making callers trigger a mutation error. |
| [#153](https://github.com/karthikcsq/google-tools-mcp/issues/153) | Open, valid | Make quote insertion explicit for generic draft/send tools; keep `replyMessage` as the deliberate auto-quote path. |
| [#156](https://github.com/karthikcsq/google-tools-mcp/issues/156) through [#159](https://github.com/karthikcsq/google-tools-mcp/issues/159) | Open, valid, one shared delivery | Extend the generic read-handle store to Sheets and Drive with a documented concurrency limit. This remains a prerequisite for making HTTP the default in [#75](https://github.com/karthikcsq/google-tools-mcp/issues/75). |
| Historical [#135](https://github.com/karthikcsq/google-tools-mcp/issues/135) follow-up | Confirmed current Sheets baseline gap; include in #156–#159 | Do not seed write authority or mint a handle from a create/read path that lacks a Drive-version baseline, especially after `initialData` fails. |

## #136: metadata-ordering sanity check

### Current disposition

Re-scope before implementation. The issue’s useful goal is better diagnostics, but its requested general “incoherent transition” detector would undo an intentional repair and would misclassify normal Google Docs comment activity.

### Evidence

- `guardMutation` already treats a Drive `modifiedTime` that moves backwards as a lagging-replica observation, keeps the newer baseline, and allows the write to continue under the downstream Docs write control: `dist/readTracker.js:157`, `dist/readTracker.js:158`, `dist/readTracker.js:165`, `dist/readTracker.js:170`.
- The regression suite deliberately asserts that behaviour and then asserts a genuinely later edit still fails: `tests/guardMutationPhantomStaleness.test.js:38`, `tests/guardMutationPhantomStaleness.test.js:45`, `tests/guardMutationPhantomStaleness.test.js:50`, `tests/guardMutationPhantomStaleness.test.js:61`.
- A revision change while Drive `modifiedTime` remains unchanged is a measured normal case for comment writes, not an incoherent transition: `live/missions/verify-comment-collateral.mjs:15`, `live/missions/verify-comment-collateral.mjs:20`.
- The current handle store treats a revision as an opaque bounded string. There is no repository-defined ordering relation that could establish that a revision “went backwards”: `dist/readHandles.js:245`, `dist/readHandles.js:362`.

### Proposed acceptance and limitation

Remove these two cases from the issue’s proposed detector:

1. A backwards Drive timestamp is already handled as expected eventual consistency. Restoring a fail-closed rejection would regress #119.
2. A moved revision with an unchanged Drive timestamp is normal for Docs comments.

Only retain a narrowly defined diagnostic if vendor semantics can establish a truly impossible combination. Until then, do not claim to distinguish bookkeeping corruption from API-replica disagreement. Revision IDs must remain equality-only tokens; they cannot support a “backwards” check. The actionable work for revision-only comments is #145.

## #137: legacy workspace isolation

### Current disposition

Open and valid. The handle path has isolated per-read workspaces, while two legacy paths still share one durable filename for every reader of a document/tab pair.

### Evidence

- The legacy filename is exactly document ID plus optional tab ID: `dist/workspace.js:60`, `dist/workspace.js:62`, `dist/workspace.js:64`, `dist/workspace.js:65`.
- `readGoogleDoc` imports the legacy helpers and backs up then rewrites that shared path: `dist/tools/docs/readGoogleDoc.js:9`, `dist/tools/docs/readGoogleDoc.js:46`, `dist/tools/docs/readGoogleDoc.js:47`, `dist/tools/docs/readGoogleDoc.js:54`.
- `replaceDocumentWithMarkdown` also imports the legacy workspace helpers and mirrors a successful legacy write into the same path: `dist/tools/utils/replaceDocumentWithMarkdown.js:43`, `dist/tools/utils/replaceDocumentWithMarkdown.js:67`, `dist/tools/utils/replaceDocumentWithMarkdown.js:472`.
- The handle runtime instead creates a generated workspace ID and uses it as a directory component, so its editable copy is per read: `dist/handleRuntime.js:241`, `dist/handleRuntime.js:243`, `dist/handleRuntime.js:244`.

### Proposed implementation

Extract a workspace allocator shared by the two models, but preserve their different lifecycle contracts:

1. Keep legacy working copies durable enough for a user to edit the returned `filePath`; do not switch the legacy tools to a transient handle workspace that disappears after a mutation.
2. Allocate each legacy read a unique read/workspace ID beneath the user workspace directory. Bind its manifest to the document, optional tab, profile partition, read timestamp, and source revision/freshness marker.
3. Make `readGoogleDoc` return that per-read path. Make a legacy `replaceDocumentWithMarkdown` update only the path it was given through `filePath`; inline markdown should not overwrite another reader’s copy.
4. Preserve `backupIfLocallyModified` before any replacement of a known legacy editable copy. The migration cannot discard a dirty copy simply because a newer reader exists.
5. Define bounded cleanup for clean abandoned legacy copies, using exact manifest paths rather than globbing.

### Acceptance

- Two concurrent legacy reads of the same document/tab return different paths and modifying one never changes the other.
- The same holds when the two readers use different configured profiles.
- A dirty legacy file is backed up and reported before a refresh or cleanup; existing recovery tests remain green.
- Handle-path ownership remains unchanged.

No Google API limitation blocks this work. It is filesystem identity and lifecycle work, so it needs fixture tests with isolated workspace roots rather than a live Docs test.

## #145: revision-only comment moves

### Current disposition

Open and valid, with two separate paths that should not be conflated.

### Evidence

- The legacy tracker queries only Drive `modifiedTime` before deciding whether there was an external change: `dist/readTracker.js:147`, `dist/readTracker.js:151`, `dist/readTracker.js:153`, `dist/readTracker.js:157`.
- It therefore cannot observe a Docs revision-only comment move when Drive time is unchanged.
- A target-less handle mutation returns before its revision probe or snapshot logic: `dist/docsHandles.js:430`, `dist/docsHandles.js:442`, `dist/docsHandles.js:444`. The probe and classification code begin only after that early return: `dist/docsHandles.js:450`, `dist/docsHandles.js:454`, `dist/docsHandles.js:465`.
- `replaceDocumentWithMarkdown` creates a lease but supplies no target range to the handle guard: `dist/tools/utils/replaceDocumentWithMarkdown.js:154`, `dist/tools/utils/replaceDocumentWithMarkdown.js:158`, `dist/tools/utils/replaceDocumentWithMarkdown.js:193`.
- The existing live mission proves only the read-tracker re-arm after this server’s own comment tools, not a handle-authorized whole-document replacement: `live/missions/verify-comment-collateral.mjs:68`, `live/missions/verify-comment-collateral.mjs:78`, `live/missions/verify-comment-collateral.mjs:87`.

### Proposed implementation

For legacy body writes, choose the issue’s safe fallback rather than treating a revision-only move as proof that the body is unchanged:

1. Add an optional Docs revision probe to the legacy guard path.
2. If Drive time is unchanged but the probe revision differs, return an explicit fail-closed message saying that comment activity may have advanced the Docs revision and that a fresh read is sufficient. Do not silently re-arm on revision inequality.
3. Keep the ordinary modified-time conflict behaviour unchanged.

For a target-less handle write, reuse the existing snapshot/projection machinery instead of the current early return:

1. Probe the revision. If unchanged, proceed cheaply.
2. If it changed, fetch the same structured snapshot used by target-aware guards and compare it with the handle’s captured projection.
3. Re-arm only when the body projection is unchanged, which covers a comment-only move. Reject a changed body without attempting the whole-document replacement.

### Acceptance

- A collaborator comment followed by a legacy guarded write either gives the explicit comment/re-read message or, if a later verified body-comparison design is adopted, succeeds. It must never re-arm based on revision inequality alone.
- A target-less handle write after this server’s own comment activity succeeds without a re-read when the structured body projection is unchanged.
- A body modification still rejects, and a Drive timestamp change still follows the existing conflict path.
- Add unit coverage for both paths and extend `live/missions/verify-comment-collateral.mjs` with read-handle plus whole-document replacement coverage.

The API limitation is crucial: the repository’s live evidence shows the comment pattern, but a Docs revision change alone does not prove which part of a document changed. The proposal therefore does not turn it into a body-edit exemption.

### Historical #144 discussion: legacy revision re-arm

The unresolved #144 thread identifies a real conditional race, but not an ordinary-path regression that should be treated as a separate high-severity defect.

- `refreshTrackedRevisionAfterComment` runs only when the document was read in the current session, explicitly excludes stateless HTTP, and fetches only `revisionId`: `dist/tools/docs/comments/trackedRevision.js:15`, `dist/tools/docs/comments/trackedRevision.js:17`, `dist/tools/docs/comments/trackedRevision.js:23`, `dist/tools/docs/comments/trackedRevision.js:24`, `dist/tools/docs/comments/trackedRevision.js:27`.
- `refreshRevision` deliberately retains the old content and Drive timestamp and replaces only the revision: `dist/readTracker.js:303`, `dist/readTracker.js:315`, `dist/readTracker.js:317`, `dist/readTracker.js:325`, `dist/readTracker.js:329`. That is correct when the completed operation was only the server’s own comment change: the body snapshot remains valid and the new revision avoids a false conflict.
- All five comment mutations reach this helper after a successful Drive comment operation; for example, add/update/delete/reply/resolve call it at `dist/tools/docs/comments/addComment.js:80`, `dist/tools/docs/comments/updateComment.js:26`, `dist/tools/docs/comments/deleteComment.js:21`, `dist/tools/docs/comments/replyToComment.js:26`, and `dist/tools/docs/comments/resolveComment.js:39`. Existing tests cover the intended same-session re-arm and fail-closed probe failure, not a simultaneous body edit: `tests/commentRevisionRefresh.test.js:35`, `tests/commentRevisionRefresh.test.js:87`, `tests/commentRevisionRefresh.test.js:126`.

The residual exposure is narrow: if another actor changes the document body after this server’s comment completes but before its revision-only probe returns, the helper can pair a new revision with the pre-comment body projection. A normal Drive `modifiedTime` observation will subsequently reject that stale state; the problematic case requires that observation to be absent or lagging as well. If the collaborator edit happens after the revision probe, Docs `writeControl` still rejects the next write. Thus this is a low-to-moderate integrity race limited to connection-scoped legacy tracking, not a reachability concern for HTTP handles.

Fold the repair into #145: after a comment mutation, fetch a structured Docs snapshot plus its revision, compare it with the stored projection, and call `refreshRevision` only if the body is equivalent. If the snapshot differs or cannot be fetched, call `requireRereadBeforeMutation` with an explicit recovery message. A revision ID cannot identify which actor or operation produced it, so a revision-only request at `trackedRevision.js:27` cannot establish this proof. Add a mocked interleaving test for comment → collaborator body edit → refresh, plus the ordinary comment-only re-arm test.

## #149: HTML comments

### Current disposition

Functionally resolved. The current converter drops unsupported comments with an explicit warning, and the replacement response reports conversion warnings before its success text.

### Evidence

- Unsupported HTML blocks produce a warning containing the dropped source rather than silently disappearing: `dist/markdown-transformer/markdownToDocs.js:592`, `dist/markdown-transformer/markdownToDocs.js:596`, `dist/markdown-transformer/markdownToDocs.js:597`.
- `replaceDocumentWithMarkdown` incorporates conversion warnings into its result: `dist/tools/utils/replaceDocumentWithMarkdown.js:491`, `dist/tools/utils/replaceDocumentWithMarkdown.js:492`, `dist/tools/utils/replaceDocumentWithMarkdown.js:496`.
- Existing coverage includes an inline HTML comment warning: `tests/markdownTransformer.test.js:741`, `tests/markdownTransformer.test.js:742`, `tests/markdownTransformer.test.js:744`.
- A direct, pure conversion during this audit of a standalone `<!-- TODO: confirm date -->` returned `Dropped unsupported HTML block containing "<!-- TODO: confirm date -->".`

### Recommended close condition

The issue accepts a warning as a resolution. Confirm that preserving comments as visible text is not a new product requirement, then close it. A small standalone HTML-block comment test would make the issue’s exact reproduction durable, but there is no functional gap to implement.

## #150: placeholder hyperlink targets

### Current disposition

Open and valid. The parser accepts the Markdown link and the converter blindly puts its normalized target into Docs link styling.

### Evidence

- The parser enables linkification and does not apply a project-level destination validation policy: `dist/markdown-transformer/markdownToDocs.js:5`, `dist/markdown-transformer/markdownToDocs.js:8`, `dist/markdown-transformer/markdownToDocs.js:14`.
- `link_open` pushes every truthy `href` into formatting with no validation or warning: `dist/markdown-transformer/markdownToDocs.js:329`, `dist/markdown-transformer/markdownToDocs.js:330`, `dist/markdown-transformer/markdownToDocs.js:332`.
- The pure converter reproduced the issue: `[signup page](%%SIGNUP%%)` produced a link style URL of `%25%25SIGNUP%25%25`, with no warning.

### Proposed implementation

Add a narrow `isSupportedExternalLinkTarget` check at `link_open` before adding the link formatting. Accept only parseable absolute targets using supported schemes such as `https:`, `http:`, and `mailto:`. For any rejected destination, leave its display text in the document as plain text and add a deduplicated warning naming the rejected target.

Do not try to repair arbitrary placeholders. In particular, do not percent-decode and reinterpret them as URLs. That could turn an intended placeholder into a link with a different meaning.

### Acceptance

- `[text](%%TOKEN%%)` inserts `text` with no link formatting and reports a warning.
- Valid `https:` and `mailto:` targets remain linked.
- A target without a scheme follows the documented unsupported-target policy.
- Tests cover percent-encoded placeholder output from Markdown-it, rather than only the source spelling.

Markdown-it has already normalized the token destination by the time `getLinkHref` reads it. The validation must therefore be correct for the normalized value and cannot depend on recovering the exact original source spelling.

## #151: Markdown soft line breaks

### Current disposition

Open and valid.

### Evidence

- Markdown-it is configured with `breaks: false`, so a single source newline becomes a soft-break token: `dist/markdown-transformer/markdownToDocs.js:6`, `dist/markdown-transformer/markdownToDocs.js:10`.
- The converter turns an ordinary soft break into a literal space and turns a Markdown hard break into `\n`, which is a paragraph boundary in Docs rather than a Docs soft return: `dist/markdown-transformer/markdownToDocs.js:359`, `dist/markdown-transformer/markdownToDocs.js:364`, `dist/markdown-transformer/markdownToDocs.js:367`, `dist/markdown-transformer/markdownToDocs.js:372`.
- The audit reproduction converted a three-line address to `Elliot Drel`, space, `BuildPurdue`, space, `West Lafayette, IN`.
- The repository already recognizes `\u000B` as a Google Docs soft return for text normalization: `dist/googleDocsApiHelpers.js:411`, `dist/googleDocsApiHelpers.js:418`.
- Markdown export currently starts from the raw Docs text-run content and only treats an actual trailing `\n` as a paragraph boundary, so it needs an explicit soft-return serialization rule: `dist/markdown-transformer/docsToMarkdown.js:477`, `dist/markdown-transformer/docsToMarkdown.js:478`, `dist/markdown-transformer/docsToMarkdown.js:491`.

### Proposed implementation

1. Convert both Markdown `softbreak` and `hardbreak` tokens to `\u000B` in ordinary paragraph content. A Docs `\n` must continue to represent a paragraph.
2. Serialize Docs `\u000B` as Markdown’s explicit hard-break form (`two spaces + newline`) before applying text-style delimiters. That creates a stable read → write cycle even if a caller started with an ordinary single newline.
3. Decide and document the table-cell rule separately. It should use the same semantic soft return only after an isolated API-fixture test proves the generated table request preserves it.

### Acceptance

- A multi-line signature becomes one Docs paragraph with soft returns, not one run-on line or several spaced paragraphs.
- `readDocument(format='markdown')` emits an explicit break that re-imports as the same soft return.
- Existing paragraph and table behaviour stays unchanged.
- Tests inspect generated `insertText` requests and an exported Docs fixture containing `\u000B`.

The product decision intentionally departs from CommonMark’s usual rendering of a soft break as whitespace. The tool description must say so; otherwise plain Markdown authors cannot predict the new Docs result.

## #152: read-only text location

### Current disposition

Open and valid. The low-level work already exists, but the only public successful listing path is an ambiguity error from a mutator.

### Evidence

- The search helper already builds every occurrence with Docs indices and contextual text: `dist/googleDocsApiHelpers.js:604`, `dist/googleDocsApiHelpers.js:629`, `dist/googleDocsApiHelpers.js:639`, `dist/googleDocsApiHelpers.js:641`.
- When no instance is supplied, it formats the full occurrence list and throws a `publicError`: `dist/googleDocsApiHelpers.js:686`, `dist/googleDocsApiHelpers.js:689`, `dist/googleDocsApiHelpers.js:690`.
- `findTextRange` is otherwise a read-only fetch-and-search helper: `dist/googleDocsApiHelpers.js:734`, `dist/googleDocsApiHelpers.js:736`, `dist/googleDocsApiHelpers.js:742`.
- `modifyText` calls that helper before any write and promotes its result into a mutation target: `dist/tools/docs/modifyText.js:260`, `dist/tools/docs/modifyText.js:261`, `dist/tools/docs/modifyText.js:269`.
- Existing tests already cover structured misses and the normalization fallbacks: `tests/findTextRangeDiagnostics.test.js:49`, `tests/findTextRangeDiagnostics.test.js:89`, `tests/findTextRangeDiagnostics.test.js:111`.

### Proposed implementation

Factor the occurrence-list construction out of `searchTextSegments` and add a `findText` tool with `documentId`, `textToFind`, optional `tabId`, and bounded `maxMatches` parameters. It should return a success envelope such as `{ matches, totalMatches, truncated }`, where each match has `startIndex`, `endIndex`, and bounded surrounding context. Keep `findTextRange` and `modifyText` compatibility behaviour unchanged: ambiguous mutation targets should still force an explicit `matchInstance`.

### Acceptance

- Duplicate text returns all bounded matches as a successful read-only call.
- The result performs no `batchUpdate` and does not require a read handle.
- Unicode normalization, Markdown list-marker tolerance, tables, and tab filtering match the existing resolver’s semantics.
- Results report truncation instead of silently omitting extra matches.

Do not document “document index equals text offset plus one” as a general invariant. The helper maps extracted text positions through structural segments precisely because Docs indices include document structure, tables, and non-text elements: `dist/googleDocsApiHelpers.js:629`, `dist/googleDocsApiHelpers.js:630`. The shortcut may hold for a simple single-paragraph document, but it is not a safe API contract.

## #153: generic threaded messages auto-quote

### Current disposition

Open and valid.

### Evidence

- Generic `createDraft`, `updateDraft`, and `sendMessage` descriptions present `threadId` only as an association field: `dist/tools/gmail/drafts.js:9`, `dist/tools/gmail/drafts.js:13`, `dist/tools/gmail/drafts.js:49`, `dist/tools/gmail/messages.js:9`, `dist/tools/gmail/messages.js:13`.
- All three call `constructRawMessage` or its attachment variant and separately attach the thread ID to the Gmail request: `dist/tools/gmail/drafts.js:29`, `dist/tools/gmail/drafts.js:37`, `dist/tools/gmail/drafts.js:69`, `dist/tools/gmail/messages.js:28`, `dist/tools/gmail/messages.js:37`.
- The helper fetches the supplied thread and appends its quoted content to every generic body: `dist/helpers.js:166`, `dist/helpers.js:168`, `dist/helpers.js:174`, `dist/helpers.js:195`, `dist/helpers.js:197`, `dist/helpers.js:199`.
- That quote includes an attribution line and nested history: `dist/helpers.js:101`, `dist/helpers.js:112`, `dist/helpers.js:116`, `dist/helpers.js:120`, `dist/helpers.js:125`.
- `replyMessage` is the explicit tool whose description promises quoted content and whose own code builds it: `dist/tools/gmail/messages.js:49`, `dist/tools/gmail/messages.js:50`, `dist/tools/gmail/messages.js:104`, `dist/tools/gmail/messages.js:112`.

### Proposed implementation

Add `quoteThread?: boolean` to `createDraft`, `updateDraft`, and `sendMessage`, defaulting to `false`. Continue to fetch the thread for correct `Subject`, `In-Reply-To`, and `References` headers, but gate `buildBodyText`’s `getQuotedContent` append behind `quoteThread === true`. Do not attempt to detect a user-written quote block; detection is unreliable for HTML, localized clients, and intentionally pasted text.

Keep `replyMessage` unchanged as the tool for the standard quoted-reply experience.

### Acceptance

- A generic threaded message preserves a caller-supplied quote exactly once by default.
- `quoteThread: true` appends exactly one server-generated quote for plain-text messages.
- The explicit reply tools keep their current quote behaviour.
- For HTML bodies, either render a safe HTML `<blockquote>` or reject `quoteThread: true` with an actionable message. Never append raw plaintext history to a MIME HTML body.
- Add wire-payload tests for all three generic tools, their attachment route, and a manually quoted body.

## #156–#159: HTTP handles for Sheets writes and Drive deletion

### Current disposition

All four are valid and should ship as one capability-expansion change, with their individual issue acceptance checks retained. They block the shared HTTP default discussed in #75.

### Evidence

- Stateless HTTP tracker state intentionally dies with the request; guarded tools without a handle must reject rather than use another request’s read: `dist/readTracker.js:12`, `dist/readTracker.js:20`, `dist/readTracker.js:23`, `dist/readTracker.js:25`, `dist/readTracker.js:114`, `dist/readTracker.js:124`.
- `readSpreadsheet` only reads cell values and records process/request-local tracker state. It neither captures Drive version metadata nor returns a handle: `dist/tools/sheets/readSpreadsheet.js:21`, `dist/tools/sheets/readSpreadsheet.js:25`, `dist/tools/sheets/readSpreadsheet.js:26`, `dist/tools/sheets/readSpreadsheet.js:28`.
- `getSpreadsheetInfo` likewise marks the resource read immediately after Sheets metadata, with no Drive version baseline: `dist/tools/sheets/getSpreadsheetInfo.js:15`, `dist/tools/sheets/getSpreadsheetInfo.js:19`, `dist/tools/sheets/getSpreadsheetInfo.js:20`.
- A successful `createSpreadsheet` asks Drive only for ID/name/link, then seeds `trackRead` even when the optional `initialData` write failed: `dist/tools/sheets/createSpreadsheet.js:34`, `dist/tools/sheets/createSpreadsheet.js:36`, `dist/tools/sheets/createSpreadsheet.js:47`, `dist/tools/sheets/createSpreadsheet.js:50`, `dist/tools/sheets/createSpreadsheet.js:52`, `dist/tools/sheets/createSpreadsheet.js:55`, `dist/tools/sheets/createSpreadsheet.js:63`.
- `writeSpreadsheet`, `batchWrite`, and the registered `clearRange` tool expose no `readHandle` parameter and immediately call `guardMutation`: `dist/tools/sheets/writeSpreadsheet.js:10`, `dist/tools/sheets/writeSpreadsheet.js:27`; `dist/tools/sheets/batchWrite.js:9`, `dist/tools/sheets/batchWrite.js:29`; `dist/tools/sheets/clearSpreadsheetRange.js:8`, `dist/tools/sheets/clearSpreadsheetRange.js:10`, `dist/tools/sheets/clearSpreadsheetRange.js:17`.
- `deleteFile` likewise exposes no handle and invokes the request-local guard: `dist/tools/drive/deleteFile.js:9`, `dist/tools/drive/deleteFile.js:20`.
- The generic store is already designed for `docs`, `sheets`, and `drive` resource kinds and binds version as well as resource identity to a caller’s principal, profile, and runtime epoch: `dist/readHandles.js:211`, `dist/readHandles.js:215`, `dist/readHandles.js:231`, `dist/readHandles.js:240`, `dist/readHandles.js:362`, `dist/readHandles.js:364`.
- Existing HTTP coverage proves the current Sheet failure is intentional: `tests/readHandleIntegration.test.js:432`, `tests/readHandleIntegration.test.js:445`, `tests/readHandleIntegration.test.js:451`, `tests/readHandleIntegration.test.js:455`.
- README and HTTP-mode documentation name all four missing handle paths: `README.md:573`, `README.md:577`, `docs/http-mode.md:64`, `docs/http-mode.md:73`.

### Naming correction

#158 and the HTTP documentation call the tool `clearSpreadsheetRange`, but the public registration and tool inventory call it `clearRange`: `dist/tools/sheets/clearSpreadsheetRange.js:8`, `README.md:379`, `README.md:577`, `docs/http-mode.md:73`. Implement the handle on `clearRange`, then correct the documentation and issue title/reference text in the same delivery.

### Proposed shared implementation

1. Add small Sheets and Drive handle adapters on top of the existing generic store. Do not copy the Docs-specific `beginDocsMutation` and workspace code.
2. For `readSpreadsheet`, obtain a Drive metadata snapshot sufficient to bind the resource ID and version, issue a `resourceKind: 'sheets'`, `scope: 'resource'` handle on HTTP, and return its expiry with the read result. `getSpreadsheetInfo` must either obtain the same baseline or stop authorizing a subsequent mutation.
3. Treat creation separately from a coherent read. If `initialData` fails, return the created ID and the partial-success status but do not call `trackRead` or mint a handle. Require a fresh, successful baseline read before any mutation. For a successful create, either take that same baseline snapshot before authorizing a later write or require `readSpreadsheet`; do not infer a version from the creation response.
4. For `getFileInfo` or a purpose-built read required before delete, retain and return Drive `version` rather than discarding it. `getFileInfo` already requests `version` but omits it from its result: `dist/tools/drive/getFileInfo.js:15`, `dist/tools/drive/getFileInfo.js:17`, `dist/tools/drive/getFileInfo.js:24`, `dist/tools/drive/getFileInfo.js:35`.
5. Require and validate the matching handle at runtime over HTTP for `writeSpreadsheet`, `batchWrite`, `clearRange`, and `deleteFile`. Preserve connection-scoped stdio behaviour.
6. Before the mutation, re-fetch current resource version and reject a stale handle before issuing a write/delete. Consume a successful Sheets or Drive handle and require a new read after mutation rather than minting a successor from an incomplete write response.
7. Add the missing `trackMutation` call or equivalent after successful stdio Sheet writes. The three Sheet modules import it but never call it, while the only production call site is the Docs handle adapter: `dist/tools/sheets/writeSpreadsheet.js:5`, `dist/tools/sheets/batchWrite.js:4`, `dist/tools/sheets/clearSpreadsheetRange.js:5`, `dist/docsHandles.js:218`, `dist/readTracker.js:289`. Without it, a second stdio Sheet mutation can compare its earlier read time against its own first write and falsely report an external change.

### Acceptance matrix

For each of #156–#159:

- HTTP read returns a capability bound to the same caller, profile, resource kind/ID, and version.
- Missing, replayed, cross-principal, cross-profile, cross-resource, and stale handles reject before a Google mutation call.
- A valid current handle permits the intended operation.
- A successful Sheets write consumes its handle; deletion consumes its handle and never returns a successor for a deleted resource.
- A failed `initialData` write returns the created spreadsheet and failure status but cannot authorize another write: the next stdio mutation requires a real read, and an HTTP response contains no usable handle.
- A successful creation, `readSpreadsheet`, and `getSpreadsheetInfo` authorize mutation only after their returned state includes a tested Drive-version baseline.
- stdio retains its existing read-before-write behaviour, including a consecutive-write regression test.
- Documentation names the actual `clearRange` tool and explains the new read → mutate sequence.

### API limitation to resolve before implementation

The generic handle store can bind a Drive version, but this checkout does not establish a Sheets Values API equivalent of Docs `writeControl.requiredRevisionId`. A pre-write Drive-version comparison detects a stale handle, but it does not by itself close the race between the comparison and a later `values.update`, `values.batchUpdate`, `values.clear`, or file deletion. Do not describe this as Docs-level optimistic concurrency until an official conditional-write mechanism for each underlying API call is verified and exercised. If no such mechanism exists, document the remaining compare-then-write race and keep the default-HTTP decision in #75 separate from the capability-restoration change.

## Suggested implementation order

1. Close #149 and re-scope #136 without code. This removes two misleading backlog items before touching guard behaviour.
2. Implement #150, #151, and #153 as independent, reviewable product fixes. They have focused pure/unit and wire-payload coverage.
3. Implement #145 before #137. It is a correctness and recovery improvement in the current guard/handle model; #137 is a contained legacy-workspace refactor afterward.
4. Deliver #156–#159 as one dedicated HTTP capability change, including the stdio Sheet post-write regression and documentation correction. Verify the conditional-write limitation before considering #75’s transport-default decision.

No issue in this set authorizes a live Google smoke test. The listed acceptance tests should use mocked API clients and the existing local HTTP facade tests; a separate explicit approval is needed before exercising a real Drive, Docs, Sheets, or Gmail account.
