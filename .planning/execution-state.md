# HTTP-first 4.0 execution state

Approved 2026-09-07: execute all phases of docs/plans/2026-09-07-repository-audit.md, open and drive PRs, validate/release, then leave a verified persistent PR monitor that triggers Codex follow-up. `update_plan` is authoritative; this file preserves evidence across context resets.

## Baseline and boundaries

- Repository karthikcsq/google-tools-mcp. Base/live main 9b3ea0bcb4327d7f009c079cd779f2f06fffd9a1, npm 3.4.6. 27 open issues, 0 open PRs when execution began.
- Root worktree t3code-e47bb87f, branch t3code/e47bb87f. Other existing worktrees are preserved. Phase branches have isolated worktrees under ignored `.planning/worktrees/` because that is the writable workspace boundary. Root owns commits, publication and final judgment.
- Only Codex subagents: Terra medium/xhigh defaults, Luna high scout only, Sol low rare hard work. Never delegate to Claude. No unrelated process termination or configuration changes. Never weaken live-smoke containment or send mail. Existing primary `.env.live-smoke` exists; reuse only through the confined harness without exposing its values.
- User authorization now includes implementation, PR publication/replies, release execution and a persistent monitor. Audit documents that say pending authorization are historical; this approval supersedes them.

## Integration contracts

- Modern transports use explicit read handles. Preserve SDK legacy support during the announced transition. HTTP stays authenticated loopback, one service per profile/account.
- Resource handles bind principal/profile/epoch/resource/scope/baseline. Range writers verify scope/current state and return successor state only after observing it. Sheets/Drive must not promise Docs-style atomic revision control.
- Error metadata is bounded code/status/retryable and fixed public reasons; arbitrary upstream messages/secrets remain private. No blind replay of uncertain writes.
- One stable static tool catalog; execution modules load lazily. Read/destructive tool boundaries stay separate. Output metadata is forwarded deliberately.
- Root assigns versions/changelog entries during integration to avoid collisions. Root regenerates combined inventory snapshots. Each agent may regenerate its own isolated fixture for scoped tests.

## Active assignments

- diagnostics_impl, Terra xhigh, `.planning/worktrees/diagnostics`, branch codex/http-v4-diagnostics: #161-163/#165, safe #146 warning cleanup. No defaults, lifecycle, resource handles, package versions or hooks.
- resources_impl, Terra xhigh, `.planning/worktrees/resources`, branch codex/http-v4-resources: #135/#156-159 and related destructive Sheets/Drive safety. Real canonical values/formula/identity prechecks, explicit handles on every modern runtime; legacy direct callers may retain fallback.
- service_impl, Terra xhigh, `.planning/worktrees/service`, branch codex/http-v4-service: #75/#154/#160/#164. Lightweight command exports `runSetupCommand` in `dist/setupCommand.js` and `runUpdateCommand` in `dist/updateCommand.js`; parse profile/config directory before importing runtime. Setup/update JSON failures use `{ok:false,error:{code,message}}`, usage exit 2, execution exit 1.
- contracts_scout and monitor_scout completed. Root verified store/annotation APIs and CLI help.

## Monitor mechanism verified so far

- Installed Codex CLI 0.153.4 supports queue, exec and exec resume; `-a` is not supported in this installed exec. Do not copy the stale skill/scout `-a never` flag.
- A harmless queue self-test to current goal/session id `01a07dcf-36d4-7702-b5df-a04ddc041c6e` failed: no rollout found for that thread. Do not claim this T3 chat can be woken.
- Implement a Windows Task Scheduler poller that triggers an isolated Codex Terra xhigh follow-up session, records its real `thread.started` ID, and resumes that ID only. Preserve workspace sandbox and subscription auth. Never manipulate T3 SQLite or use danger-full-access. Arm follow-up only after implementation ends; polls may observe earlier without changing code. Register every session PR, fingerprint state/head/base/reviews/threads/comments/checks, retain pending events on failures, serialize runners, and verify an actual trigger and durable task before final.

## Remaining

Phase 1 quality gates; Phase 2 resource and Docs safety; Phase 3 service/setup/bootstrap; Phase 4 Docs/Gmail/MIME; Phase 5 catalog/deprecation; Phase 6 real HTTP, live smoke, cross-client/OS/release checks and independent PR review. Persistent monitor installation and trigger verification. Nothing is considered released until registry verification succeeds.

## PR ledger

- PR #171 https://github.com/karthikcsq/google-tools-mcp/pull/171, branch codex/http-v4-diagnostics, initial commit 8a48115. Version 3.4.7. Root verified 99 suites / 1456 tests passed / 2 skipped, 144.792s; confined Docs/Drive16/16 passed with full cleanup; releasecheck and pack185entries passed. Open, pending remote CI/published review; no tag/release yet. Registry `.planning/pr-monitor-registry.json` contains it; followup remains unarmed while root implements.
- Published head 74e16c06058477770b58d0a2b07564f9cb1742c6 adds PR link to changelog. Linux Node20/22 CI passed on that head. GitHub Codex review (requested in comment5576825306) completed and found three valid items: transport errors with no HTTP response need a closed retry classification (discussion3953205396); direct read handlers discard 403 quota causes (3953205403); production setup/doctor selection persistence must be wired (3953205408). Do not merge until fixed, independently verified, repushed and reviewed. diagnostics_review temporarily paused quality and is implementing these in diagnostics.
- Historical review replies/resolutions verified: #132 reply discussion3953196698 (anonymous environment endpoint200 and query removed), #140 discussion3953198663 (auth latch fixed in1e28c2e and regression), #147 discussion3953200357 (successful v3.4.6 trusted publish run33976716427, Node24.20/npm11.19/provenance). GraphQL returned isResolved:true for allthree. Seven older unresolved threads remain for resource/Docs/docs/release work.

## Validation

Audit baseline: 97 suites passed, 1429 tests passed, 2 skipped on Windows Node 26.7.0. Production audit zero vulnerabilities. Current main CI and npm publication were green. Execution has not yet produced an integrated candidate.

## Execution checkpoint, 2026-09-07 23:26 UTC

- Diagnostics scoped implementation passed 9 suites/146 tests. Root full run found 3 failed suites: relative node_modules dependency setup (root created a child junction), HTTP lifecycle fixture must explicitly select HTTP for new transport-aware status, and Docs write-control assertion must expect safe OperationError rather than raw API text. Independent reviewer additionally reproduced invalid setup/update options reaching config imports and required-but-undetected clients disappearing from doctor. `diagnostics_review` now implements these bounded corrections; root will recheck and rerun. Older diagnostics worker cannot be resumed in the current agent runtime; reuse the three current worker threads.
- Initial confined Docs/Drive live run found revoked OAuth and was canceled. User renewed sign-in and replied done. Retry is running successfully through real scenarios in diagnostics worktree, log `.planning/live-smoke-diagnostics-retry.log`, exec session 7133. No mail sends or out-of-sandbox writes.
- Resources first full run reports 97 suites/1430 passed/2 skipped. Root has not accepted it: missing negative/concurrency tests and structure baselines omit formatting/validation/table/chart state; deleteTable with data clearing needs actual range authority. Structure successors must expose their newly observed state. Requests sent to resources_impl.
- Service scope continues; root requested full update transaction serialization/supervisor quiescence, scratch candidate verification, rollback even when npm install partly fails, independent per-client rollback, and credential/config/supervisor restoration. No user global installation or service has been changed by this implementation.
- Publication sequence: diagnostics patch first, quality/prerelease plumbing next, then breaking phase candidates with distinct prerelease versions, integrated release acceptance and stable 4.0.0. Root assigns versions when each branch is reviewable. No tags or PRs yet.
- Live retry completed successfully: 16 Docs/Drive scenarios passed, none failed/skipped; cleanup trashed 22/22 created items, test folder empty, no drafts retained, no stdout leaks. Root verified exec session 7133 exit 0. Historical expectedOnBase markers describe older unfixed code; their mismatch is not a scenario failure.
- Cross-phase #165 gap identified by root: many direct tool catch blocks still map any upstream 403 to UserError before the facade sees its cause (e.g. Drive getFileInfo/listDriveFiles, Docs readGoogleDoc, Sheets batchWrite). Keep #165 open until safe cause propagation/classification is verified through authentic production registered tools across these paths. Initial diagnostics PR must not overclaim whole-repository coverage.
- Monitor model name verified in local Codex models_cache.json: gpt-5.6-terra is available. Existing queue self-test limitation remains; use independent CLI follow-ups.
- Quality checkpoint: `.planning/worktrees/quality` has local pinned devdeps (HUSKY=0, no sharedGit config touched), hooks/CI/prerelease/docs drafts. qualityReleasePlumbing/packageContents focused tests pass; two releaseConsistency expected-message assertions need correction, packed consumer probe/inventory/full gates remain. Worker paused for PR171 fixes; resume afterward. Root has not reviewed quality diff yet.
- Resource follow-up: worker reports bounded readCellFormat format/validation baseline, actual chart/table structural fingerprints, value handle for deleteTable(deleteData), text-visible observed successors, blank-grid creation seed, new failure/concurrency/modernstdio tests. Root has not verified those latest edits yet. Requested real HTTP confined live scenarios for Sheets read/write/batch/clear and Drive deletion, using existing guard and owned resources; worker writing before handoff.
- Shared setup manifest contract is being frozen across diagnostics and service: `dist/service/setupManifest.js`, `http-setup-manifest.json`, schemaVersion1/profile/transport/selectedClients/updatedAt/supervisor. Root requested nullable supervisor for old unsupervisedHTTP selections, verified manager string for new managed setup, and update must refuse unmanagedHTTP before mutation. Diagnostics old registerClients will persist successful selections and doctor reads them; service newcore reuseshelper. Preserve prior required clients on decline/partial failure. Root merges narrow setup.js overlap.

## Root review findings sent during wave 1

- Diagnostics: preserve auth recovery for writes while restricting transient retries to known reads; distinguish exhausted daily quota; never advertise retryability for an uncertain mutation. Preserve quota causes through helper 403 mappings. Selected missing clients must fail doctor, unlike merely installed clients. Early version/help must precede config/runtime imports.
- Resources: returned values and handle fingerprint must use the same observation; check actual canonical values/formulas, not only lagging Drive version. Preserve actual metadata title/hidden fields. Allow A1 anchor writes when the expanded output is in handle scope. Do not silently accept collaborator data while minting a successor. Bind Drive deletion to observed metadata as well as version. Keep useful readonly unbounded/named ranges without granting unsafe write authority.
- Service: recover crashed/partial/recovery locks and verify Windows process identity without killing unrelated processes. Handle async spawn failures and enforce deadlines/config/version. Use fileURLToPath on Windows. Protect command error output. Back up/reconcile all selected clients as a reversible transaction. Verify the healthy service is actually supervised, not a detached child beside a failing scheduled task. Reuse core in wizard and noninteractive flow; persist transport and initialize selected profile before captured config imports.

These are review requests, not claims that all fixes are verified. Worker handoffs and root/independent tests must close each item.

## Execution checkpoint, 2026-09-08 00:10 UTC

- Resources worker completed local full suite: 97 suites, 1439 passed, 2 skipped. Root real loopback HTTP scenario resource-read-handles passed all assertions, including Sheets successor/stale flow and Drive rename stale rejection/fresh trash. Journal 2026-09-08T00-05-01-259-ef78.jsonl records 1 passed, 0 failed; cleanup 2/2, no leftovers/drafts/stdout leaks. PowerShell wrapper returned 1 despite clean journal (native stderr handling to isolate on next final run); do not claim shell exit 0 yet.
- Root still found chart specs omitted from observedStructure and format simplification potentially hiding baseline fields. Sent bounded fix to resource worker before Docs phase. Worker then moves to precreated Docs worktree; root owns resource publication.
- Service source now has default runArgv, valid SemVer, scoped supervisor identity, heldLock during rollback, independent restore attempts, unmanaged HTTP refusal. Remaining verification includes actual candidate MCP probe beyond help/version, replacement-supervisor quiescence before rollback, and fixed public error messages instead of raw allowlisted-code messages. Full suite pending.

## Root review continuation, 2026-09-08 00:20 UTC

- Resources corrections requested and now being regression-tested: return full chart specs and raw bounded userEnteredFormat represented by authority; legacy no-context structural/formatting leases must supply actual sheet metadata; copyFormatting must authorize Google's expanded copy destination when source exceeds destination. Primary Google CopyPasteRequest documentation explicitly confirms this expansion. Worker to freeze after scoped tests, then Docs; root runs final full/live and publishes draft.
- Diagnostics correction checkpoint: private cause propagation now spans 18 allowlisted direct read handlers; transport-code classification and authentic registerAllTools HTTP regression are written. Root caught unconditional selectedClients.add on declined registration and requested added/replaced/unchanged only, plus actual no-response mutation regression. Full/publish/re-review still pending.
- Root actual Windows service probe returned identity:null because raw CIM CreationDate is localized DateTime text. Worker changed explicit UTC ticks; root must rerun real probe. Additional original lifecycle/transaction gaps being closed: two-contender partial lock recovery cannot delete replacement locks, rollback compensates partially installed supervisors, quiesces before restoration, and verifies client/credential restoration. Long-lived Windows tasks need explicit unlimited execution and battery settings; public stop/restart must coordinate supervision.
- Live GitHub refresh still shows the same 27 open issues and PR171 only; no new issue scope discovered since baseline.

## PR172 published, 2026-09-08 00:23 UTC

- Draft https://github.com/karthikcsq/google-tools-mcp/pull/172, branch codex/http-v4-resources, commit9fd5e8a. Root reviewed and closed projection visibility, legacy metadata adapter, and expanded CopyPaste destination findings. Full root run exit0:99 suites/1446 passed/2 skipped,117.334s. Releasecheck/whitespace pass. Package dry-run186entries410353bytes1663407unpacked; used process-local temporary npm cache after sandbox denied defaultcache.
- Root final confined actual HTTP scenario exit0:1passed/0failed/0skipped, cleanup2/2, folderempty, no drafts/leaks. Journal resources/live-smoke-results/2026-09-08T00-16-34-330-b1ee.jsonl. This replaces the prior ambiguous PowerShell wrapper code; explicit exit LASTEXITCODE fixes wrapper reporting.
- PR remains draft with version3.4.6 until quality prerelease gate lands; assign distinct4.0.0-rc.1+changelog before merge. Body .planning/worktrees/resources/.planning/resources-pr.md. GitHub Codex review requested comment5577144125. Registry includes171+172, unarmed.
- resources_impl now implementing Docs wave in .planning/worktrees/docs; root owns resource PR review follow-up.

## PR171 corrections published and reviewed threads closed, 2026-09-08 (verified at 00:33 UTC)

- Head0efc96c (Address diagnostics review findings in production paths) pushed. Same3.4.7 PR version; changelog/body now describe persisted selections, private direct-read causes, and no-response transport handling. Root full nativeexit0:100suites,1469passed,2skipped,126.098s. Root live16/16exit0, cleanup22/22, folderempty/no drafts/leaks; journal2026-09-08T00-24-11-252-8e37.jsonl. Releasecheck/pack186entries404287bytes1624617unpacked passed.
- Replied original171 findings with commit+evidence: transport discussion3953351810, causes3953352055, selections3953352282. GraphQL confirms all3threadsisResolved:true. Fresh @codex review requested comment5577229442. Wait currentheadCI and freshreview beforemerge.
- diagnostics_review resumed quality worktree; quality/service coordinating shared dependency-free dist/service/probeCandidate.js, with service instructed to copy stable helper and integrate actual stdio candidate probe before global mutation.
- PR172 Codex review completed9fd5e8a with3validfindings: metadata64nodebudgetrejects9ranges/8sheets (3953337820); default rendered values hide formula authority (3953337825); productiongetSpreadsheetInfo stillomitschart.spec despitehelperfix (3953337829). Root verifiedsource and delegated boundedcorrections to resources_impl, pausingDocs safely. Need actualregisteredHTTP regression forchartoutput, max32range/successor+multisheetbudgets, and visibleentered/formulastate onread/createcopy/successor. No reply/resolutionuntilverifiedrepush.
- Root Windows process identity correction independently verified pid48456, win32:639244237247188970, stabletworeads true/nativeexit0.

## User-requested restart pause, 2026-09-08 01:02 UTC

Root stopped implementation, review, publication and new delegation. Existing agents may finish current work and persist handoffs. Do not resume any queued task until the user explicitly instructs it. Authoritative restart details: .planning/RESTART-CHECKPOINT.md. Resource review corrections are committed locally as 7c1cd1b and NOT pushed; exact full suite 99/1449 passed/2 skipped and final live HTTP scenario passed with cleanup2/2. No PR merged/release/monitor installed. Docs is frozen but not independently verified; diagnostics latest fixes are worker-tested but not root-reviewed; Gmail and Sol lock assignments were already active when pause arrived.
