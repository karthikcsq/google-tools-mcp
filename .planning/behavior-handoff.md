# Gmail and MIME behavior handoff

Status: **in progress — checkpoint created before implementation**. This worktree owns
#73, #153, and #166–#169 only. No Google mutation, sending, filter creation, commit,
push, or version change has been performed.

## Approved contract recorded before edits

| Issue | Required behavior | Planned production seam | Planned evidence |
| --- | --- | --- | --- |
| #73 | RFC 2231 filenames must preserve long printable ASCII spaces/semicolons and UTF-8 through a real MIME parser. | `dist/mime.js` parameter encoder and Gmail message/draft builders. | Jest plus independent Python `email` parser; a **defined, unrun** confined draft-readback scenario. |
| #153 | A generic `threadId` preserves the supplied body by default. Quoting is opt-in, threading headers are correct, and HTML quotations are escaped/structured. | `dist/helpers.js`, then send/draft schemas. | Raw MIME payload tests for plain and HTML. |
| #166 | `countOnly` pages only IDs at no more than 500 per call; budgets, continuation, completeness, and estimate precision are explicit. | `listMessages` and a shared paginator. | Multi-page/preserving-filter/no-`messages.get` tests. |
| #168 | Read-only preview compiles only faithful criteria, returns bounded samples and optional enumerated count, and never mutates. Creation does not scan after writing. | Separate read-only filter-preview registration sharing the paginator/compiler. | Compiler, bounded sample/count, unsupported, and quota/partial tests. |
| #167 | Explain evaluates current eligibility only; query uncertainty is explicit and historical attribution is unavailable. | Separate read-only filter-explain registration sharing criteria normalization. | Full-message/simple criteria and complex-query indeterminate tests. |
| #169 | Local, account/profile/filter-scoped versioned notes with atomic writes, bounded text, overlays, orphan reporting, and partial-success reporting. | New private note-sidecar module plus `manageFilter`. | Note lifecycle, mismatch, malformed data, atomic/failure path tests. |

## Evidence reviewed

- `.planning/next-wave-briefs.md` Gmail/MIME section and `.planning/audit-gmail-findings.md`.
- `.planning/brief-gmail-filename.md` documents the pre-fix loss of a long mixed
  French/Japanese filename.
- `.planning/audit-mime-result.json` contains the reproducible ASCII continuation
  corruption: an expected semicolon/space filename parsed as `Quarterlyencenancefinance`.
- `.planning/findings/pr111.md` preserves the human review warning that malformed
  folding must never emit a blank physical header line.

## Current repository findings

- `dist/mime.js` already has an RFC 2231 encoder but its long printable-ASCII
  continuations are unquoted, so a semicolon/space filename can be parsed as parameters.
- `constructRawMessage*` automatically append thread history for every `threadId`;
  this violates #153 and can append plain quoted text to an HTML body.
- `listMessages` forwards Gmail's estimate without a precision marker and has no
  count-only paginator.
- `manageFilter` currently only proxies create/delete/get/list and stores no notes.

## Files changed so far

- This handoff checkpoint only.

## Open implementation steps

1. Correct the RFC 2231 continuation encoding and add parser/payload coverage.
2. Add opt-in `quoteThread`, structured HTML quote construction, and threading regressions.
3. Add bounded count-only pagination and estimate labeling.
4. Add independently read-only preview/explain tools with conservative compiler/matcher.
5. Add private atomic note sidecar and filter overlays/failure reporting.
6. Add unrun confined live scenario definitions, regenerate inventory, run focused then full suite, and update this handoff with exact results.
