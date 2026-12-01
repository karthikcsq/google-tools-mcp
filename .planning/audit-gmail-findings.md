# Gmail issue audit, #165 through #170

Audited 2026-09-07 against the supplied issue snapshot in
`.planning/audit-open-issues-2026-09-07.json` and the current working tree. This is a
design audit only. It makes no Gmail calls and proposes no GitHub action.

## Platform boundaries that shape the work

- The Gmail Filter resource has only `id`, `criteria`, and `action`; its REST resource
  exposes `create`, `delete`, `get`, and `list`, with no update or replacement method.
  A delete/create sequence therefore cannot be made atomic by this MCP server. See
  [Google's Filter reference](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings.filters).
- `users.messages.list` calls `resultSizeEstimate` an "Estimated total number of
  results." The reference documents neither a cap of 201 nor any cap sentinel. Treat
  the observed 201 plateau as a real compatibility report, but do not infer that 201
  means "at least 201." See [the list response reference](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list).
- A Gmail Message exposes current `labelIds` and `historyId`; a Filter exposes current
  criteria/action. Neither resource has a filter-application or causation field.
  An explanation can evaluate current filters, but cannot establish which filter acted
  when a message arrived. See [Message](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages#Message)
  and [Filter](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings.filters).
- Gmail documents `rateLimitExceeded` and `userRateLimitExceeded` as actionable 403
  reasons, and recommends exponential backoff. See [Resolve errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors).

## Disposition and sequence

| Issue | Disposition | Suggested order |
| --- | --- | --- |
| [#165](https://github.com/karthikcsq/google-tools-mcp/issues/165) | Accept as a cross-cutting error-boundary bug. | 1 |
| [#166](https://github.com/karthikcsq/google-tools-mcp/issues/166) | Accept. Preserve Gmail's estimate as an estimate; add an opt-in enumerated count. | 2 |
| [#168](https://github.com/karthikcsq/google-tools-mcp/issues/168) | Accept a read-only preview. Decline an atomic `replace` promise and do not couple an exact scan to creation. | 3 |
| [#167](https://github.com/karthikcsq/google-tools-mcp/issues/167) | Accept after reframing it as current-match evaluation, never historic attribution. | 4 |
| [#169](https://github.com/karthikcsq/google-tools-mcp/issues/169) | Accept as local, profile-scoped metadata after the filter flow is stable. | 5 |
| [#170](https://github.com/karthikcsq/google-tools-mcp/issues/170) | Accept a description and discovery audit first. Defer tool merging until that audit finds a truly identical pair. | 6 |

The shared implementation seam is a Gmail message-ID paginator plus a conservative
filter-criteria compiler. It serves exact-count and preview work. The explanation
feature should use it only where it can give an honest current-state answer.

## #165: preserve safe, actionable Google API failures

### Verified cause

- `dist/mcpServer.js:60-67` returns the one generic failure string for every exception
  that was not explicitly branded public.
- `dist/mcpServer.js:69-78` records an HTTP status as `HTTP_<status>` but stores the
  same generic wording in `errMsg`, so `troubleshoot` cannot distinguish a quota 403
  from a missing-resource 404.
- `dist/errors.js:102-130` already has `getApiErrorDetail()`, which deliberately reads
  only the structured `error.response.data.error.message` and code supplied by the
  Google API. The generic MCP boundary does not currently use it.
- `dist/tools/index.js:454-467` exposes persisted `lastFailures`, so any new
  diagnostic field is a caller-visible privacy boundary.
- `tests/mcpServerFacade.test.js:558-590` already protects the central contract that
  only explicitly public errors cross the caller boundary and that secrets are redacted.

### Recommended design

Add one central Google-API error classifier at the MCP boundary. It should recognize a
structured Google response, produce a new `PublicToolError`, and otherwise preserve the
existing generic fallback. The public message should include a bounded status/reason
classification and safe guidance, for example:

`Gmail API rate limit (HTTP 403, userRateLimitExceeded). Retry with exponential backoff.`

Use the API message only through the established structured-detail/redaction path. Do
not pass through `error.message`, stacks, request URLs, or arbitrary caught text. Store
the same bounded classification in `lastFailures`; it must not turn the persistent JSONL
log into a raw Google error dump.

Classify at least rate limits (retry/backoff), authentication, permission/domain policy,
not-found, conflict/precondition, and transient 429/5xx responses. A 403 is not itself a
rate-limit classification, so `domainPolicy` and daily quota must receive different
guidance.

### Acceptance and caveats

- Synthetic Google-shaped 403 `rateLimitExceeded` and `userRateLimitExceeded` errors
  produce retry guidance; a 404 says the resource was not found; a plain internal
  `Error` stays generic.
- MCP result text and `troubleshoot.lastFailures` contain no registered secret, bearer
  token, request URL, or stack. Retain the redaction regression test and add each new
  classification to it.
- Test 403 permission/domain policy separately from rate-limit 403. This prevents the
  original issue's retry advice from becoming misleading for every 403.

## #166: make count precision explicit

### Verified cause

- `dist/tools/gmail/messages.js:248-283` forwards Gmail's list response unchanged,
  including `resultSizeEstimate`; its tool description calls the endpoint a list with
  optional filtering and gives no precision caveat.
- `dist/tools/gmail/messages.js:271-281` fan-outs one `messages.get` per returned ID
  whenever a format is requested. It is unrelated to counting and increases the chance
  of a rate-limit failure on a large formatted list.
- `dist/tools/gmail/labels.js:44-48` can return Gmail's exact label totals through
  `manageLabel action=get`, but that cannot count an arbitrary `q` query.
- Gmail's documented list response has `nextPageToken` and an *estimated* total only;
  its documented maximum page size is 500. There is no documented 201 cap or cap flag.
  See [users.messages.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list).

### Recommended design

Keep the existing scalar for compatibility, but describe it as Gmail's estimate and add
an unambiguous precision field such as `resultSizeEstimatePrecision: "estimate"`. Do
not emit `capped: true` merely because the estimate equals 201: that would convert an
undocumented observation into a false fact for a mailbox with exactly 201 results.

Add `countOnly: true` to `listMessages`. In that mode, page `users.messages.list` at
500 IDs per call, sum returned IDs, and return `messageCount`, `complete`,
`pagesScanned`, and a continuation token if an explicit API-call/page budget stops the
scan. Never fetch message bodies or metadata in count-only mode. A completed result is
an exact count of the pages observed during that scan, not a transactional mailbox
snapshot: mail arriving, deletion, or reclassification while paging can change it.

### Acceptance and caveats

- The normal list response preserves `resultSizeEstimate` and says it is an estimate;
  it never claims the undocumented 201 behavior is a platform guarantee.
- A three-page mocked query returns the summed ID count and passes the original `q`,
  labels, spam/trash option, and each `pageToken` through unchanged.
- Count-only makes no `messages.get` calls. Interrupted/budget-exhausted scans are
  explicitly incomplete and never presented as exact totals.
- Label totals remain a faster exact option only for a single label, as documented by
  [Label](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.labels#Label).

## #168: add a non-mutating filter preview; do not promise atomic replacement

### Verified cause

- `dist/tools/gmail/settings.js:269-317` allows only create/delete/get/list. Create
  calls `filters.create` directly at `:304-305`; there is no preview path, and delete is
  a distinct call at `:307-308`.
- `tests/gmailConsolidation.test.js:127-136` verifies the direct create request shape;
  `:237-247` verifies only today's required-field validation.
- Gmail documents that removing `UNREAD` marks mail as read. See [Manage Gmail
  filters](https://developers.google.com/workspace/gmail/api/guides/filter_settings).
- The Filter REST resource has no update/replace method. A server-side `replace` action
  could sequence create/delete, but cannot make either the gap or overlap atomic.

### Recommended design

Add `manageFilter action="preview"` before adding any replacement behavior. It accepts
criteria, compiles only criteria whose Gmail-search equivalent is known, and returns a
read-only result with a bounded sample plus either an estimate or the opt-in enumerated
count from #166. The output must name its precision and include the generated query so a
caller can inspect it. Unsupported criteria composition must return an explicit
unsupported/indeterminate result; it must never silently use a looser local match.

Keep creation separate. Do not make create run an unbounded count after mutating: a
successful create followed by a quota failure would leave an ambiguous response and
would make an opt-in write unexpectedly expensive. The caller should preview, review,
then create.

Do not advertise an atomic `replace`. If a later issue chooses to offer a best-effort
replacement, require an explicit `createFirst` or `deleteFirst` strategy, report both
filter IDs and every completed step, and state the inevitable duplicate-rule or no-rule
window. There is no safe default that erases that tradeoff.

### Acceptance and caveats

- Preview cannot reach `filters.create`, `filters.delete`, or any other mutation.
- Samples are capped and fetched with bounded concurrency; exact count uses pagination
  without fetching every matching message body.
- Unit tests cover compiler output for each supported criterion, a multi-page exact
  scan, sample limiting, an unsupported criterion, and quota failure. The quota result
  must retain a truthful partial result and a retryable classification from #165.
- There is no acceptance criterion saying a replacement is atomic, because Gmail's API
  does not provide an operation that could satisfy it.

## #167: explain current eligibility, not historical causation

### Verified cause

- `dist/tools/gmail/settings.js:271-315` exposes no explain action and has no matcher;
  it simply forwards the four Filter REST operations.
- `dist/tools/gmail/messages.js:230-244` can obtain a full message for local inspection,
  but current code has no connection from that data to filters.
- The API's Message schema records current labels and its last history record, while the
  Filter schema records only current criteria/action. Neither has a filter ID applied to
  this message. See [Message](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages#Message)
  and [Filter](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings.filters).
- `query` and `negatedQuery` use Gmail-search syntax, per the
  [Filter reference](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings.filters).
  A partial local parser would therefore give false certainty for complex queries.

### Recommended design

Add `manageFilter action="explain"` only with this contract: "evaluate which *current*
filters match the message as it is now; Gmail cannot report which filter historically
changed it." Return every filter as `matches`, `doesNotMatch`, or `indeterminate`, plus
the action it would apply and the evidence for the result. The top-level response should
always include `historicalAttribution: "unavailable"`.

Evaluate simple individual Filter criteria from a fetched full message. For `query` and
`negatedQuery`, use Gmail's server-side search only when the target can be identified
reliably and the generated equivalent query is known; otherwise return `indeterminate`.
Never invent a partial parser and label its output definitive. This keeps the feature
useful for the cited sender/UNREAD diagnosis without saying it proves a historic cause.

### Acceptance and caveats

- A sender/recipient/subject/attachment/size fixture produces matching evidence and the
  relevant `addLabelIds`/`removeLabelIds` action.
- A complex Gmail query produces `indeterminate` with the reason, not a guessed match.
- The result never says a named filter "caused" an existing label state. Current labels
  may have changed after delivery, including by the filter action being investigated.
- The tool has a bounded filter and API-call budget and reports incomplete evaluation
  rather than silently omitting filters from a large account.

## #169: local filter notes need an explicit ownership and failure contract

### Verified cause

- `dist/tools/gmail/settings.js:269-317` returns Gmail's Filter resource unchanged;
  there is no local note parameter or overlay on create/get/list.
- Gmail's Filter schema contains only `id`, `criteria`, and `action`; its ID is
  server-assigned. There is no server-side description field. See [Filter
  reference](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings.filters).
- `dist/config.js:18-59` validates `GOOGLE_MCP_PROFILE` and selects a profile-specific
  configuration directory. `dist/httpState.js:20-36`, `:64-83`, and `:146-157` show the
  established pattern for private configuration files and atomic state publication.

### Recommended design

Store notes in a versioned sidecar under the selected config directory, for example
`filter-notes.v1.json`, keyed by Gmail filter ID and bound to the account observed by
`getProfile`. The sidecar must be explicitly described as local to this machine and
profile. If the account changes, do not attach old notes to the new account; return them
as orphaned metadata for review.

Add optional `note` to create and surface notes from get/list. Write the sidecar only
after Gmail returns the new server ID. On successful Gmail delete, prune the matching
note. Use a restrictive directory/file mode and an atomic temp-file/rename write; do
not put note text into diagnostics or structured logs. Keep note length bounded.

When Gmail succeeds but a sidecar write fails, return a partial-success response naming
the created filter ID and the local-note failure. Do not attempt to delete the working
Gmail filter as rollback. That preserves the caller's explicit external mutation and
makes recovery possible.

### Acceptance and caveats

- Create with a note returns Gmail's ID plus the local-note status; list/get overlays the
  note only for the active profile and account.
- Tests cover malformed sidecar recovery, account mismatch, stale ID detection,
  create-success/note-write-failure, delete-success/note-prune-failure, restrictive
  permissions, and concurrent atomic writes.
- A delete/recreate necessarily gets a new Gmail ID. Any future best-effort replacement
  can carry a note forward only after reporting the non-atomic external operation.

## #170: improve first-line selection guidance before changing the tool surface

### Verified cause

- `dist/tools/index.js:141-221` registers related capabilities through twelve category
  loaders, and `:226-257` eagerly loads every category and then optionally adds legacy
  aliases. A broad tool-list response is therefore expected behavior.
- `dist/tools/index.js:259-275` already offers `help tool=<name>` for a single full
  schema, but a deferred client still needs a clear name/description to choose that
  tool in the first place.
- `dist/tools/gmail/settings.js:269-292` and `dist/tools/gmail/labels.js:7-23` show
  that action-based consolidation already exists where methods share one coherent
  resource and schema.
- `tests/toolDescriptions.test.js:34-104` already pins sibling references for several
  Docs editing tools. There is no equivalent inventory-wide disambiguation check.

### Recommended design

Start with a no-behavior-change inventory. Capture the actual default tool registry,
identify name-level clusters, and give each member a one-line primary-job description
that names the closest sibling and its boundary. Add a table-driven description test for
every reviewed cluster. The four clusters named in #170 are appropriate initial cases.

Do not merge tools in this pass. First determine whether each candidate has identical
authorization, mutation semantics, pagination, output shape, and error contract. Where
they do not, a parameterized omnibus tool makes selection harder and makes compatibility
costly. A later consolidation should retain old names as documented compatibility
wrappers until a release policy explicitly permits removal.

### Acceptance and caveats

- A generated inventory records every default tool, its primary verb/resource, its
  nearest sibling, and the deciding boundary. It is reviewed before code changes.
- Each changed description leads with that boundary and names the sibling where one
  exists; a table-driven test prevents vague descriptions from returning.
- The normal registry size and legacy-alias opt-in behavior remain unchanged in this
  first pass. No tool is removed or merged merely because names look similar.
