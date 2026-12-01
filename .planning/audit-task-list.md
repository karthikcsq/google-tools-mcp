# Repository audit task list

Updated: 2026-09-07. Scope: comprehensive audit and suggested approach for review, before implementation or release.
TaskCreate/TaskUpdate/TaskList are unavailable. During the audit this file recorded task state; the maintainer subsequently approved execution and selected Codex `update_plan` as the authoritative task source. See execution-state.md for implementation evidence and handoffs.

- [x] Read global instructions and prior migration pointers.
- [x] Verify checkout, remote, worktrees, version, and live main SHA. Clean baseline: 9b3ea0bcb4327d7f009c079cd779f2f06fffd9a1, v3.4.6.
- [x] Fetch and review all open issues, full comments, closed backlog context, PRs and release/CI state.
- [x] Audit current MCP standards and official SDK/client release evidence. Current protocol 2026-07-28; npm latest SDK server/node 2.0.0; both modern and legacy wire support exist.
- [x] Trace issues into runtime, defaults, setup/auth/lifecycle, tools, safety and diagnostics.
- [x] Check tests, package/dependency health, release gates and operational coverage. 97 suites passed; 1429 tests passed, 2 skipped; Windows Node 26.7.0, 145.247 seconds. Production audit zero; release check and package dry-run passed. CI on main green. Main unprotected; ruleset list empty.
- [x] Verify primary Google API capability boundaries: Docs WriteControl differs from Sheets values update and Drive delete; Gmail estimates/filter replacement/attribution limits are recorded in the plan.
- [x] Trace and reconcile closed-work residue: #73/#127 MIME, #135 Sheet baselines, #140 OAuth, #144 legacy refresh, #146 contributor/error boundary, #147 npm provenance, and #148 PowerShell release documentation.
- [x] Write complete issue disposition matrix and phased implementation/deprecation/release proposal.
- [x] Independently verify the integrated plan/task list and deliver the review artifact with limitations. Root final review confirmed the exact 27-issue matrix, #144/#149 wording, unchanged live state (27 open issues, 0 open PRs), and no reviewer blockers.

## Approved implementation, tracked in update_plan

These six phases were approved for execution on 2026-09-07, including PR publication, review follow-up, release work and persistent monitoring. The list below records the audit handoff; current phase status lives in `update_plan` and execution-state.md.

- [ ] Phase 1: shared contracts and immediately useful diagnostics (#130, #155, #161-163, #165).
- [ ] Phase 2: complete the state and safety model (#135, #136, #137, #144, #145, #156-159).
- [ ] Phase 3: HTTP service, startup and installation migration (#75, #154, #160, #164).
- [ ] Phase 4: document and Gmail behavior verification/implementation (#73/#127, #149-153, #166-169).
- [ ] Phase 5: simplify and deprecate the public surface (#170 and the HTTP-first migration window).
- [ ] Phase 6: integrated release verification and publication, including the closed-issue exception ledger.

Evidence snapshots: audit-open-issues-2026-09-07.json, audit-open-prs-2026-09-07.json, audit-github-issues-2026-09-07.json (all history).
Additional evidence: audit-tests.log, audit-dependencies.json, audit-inventory.json (160 default tools), audit-pack.json, audit-mime-probe.mjs, audit-mime-result.json, audit-publish-evidence.txt, audit-history-findings.md, audit-gmail-findings.md. Temporary npm cache placed under TEMP after default npm cache write permissions prevented registry version reads. No configuration or credential changes.
The audit step itself changed no runtime or GitHub state. The subsequent instruction to execute the plan authorizes the implementation and release program.
