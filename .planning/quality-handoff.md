# Quality and release plumbing handoff

Branch: `codex/http-v4-quality`  
Base: `9b3ea0bcb4327d7f009c079cd779f2f06fffd9a1`

## Scope

Implement issue #130 hook and release/package gates, prerelease release-flow
support, CI coverage across supported Node versions and operating systems, and
issue #148 native PowerShell 5.1/Bash packed-install instructions. This
worktree does not contain diagnostics changes. Version and changelog ownership
remain with the root integration worktree.

## Discovery complete

- Registry verification on 2026-09-07 confirmed `husky@9.1.7` (Node >=18),
  `lint-staged@15.5.2` (Node >=18.12), and `prettier@3.9.6` (Node >=14), all
  compatible with the package's Node >=20 engine.
- The package only publishes `dist`, so the install-time hook bootstrap must be
  inline and must exit successfully when the package is installed without Git
  or development dependencies.
- Current release parsing only accepts bare `X.Y.Z`; current test CI only runs
  Linux Node 20/22 and uses floating action tags.

## In progress

- Added pinned tooling, staged-only formatting, full local pre-push gates, and
  a safe inline Husky bootstrap. The bootstrap only invokes Husky when both
  `.git` and `node_modules/husky/bin.js` exist, and respects `HUSKY=0`.
- Added SemVer prerelease precedence logic and a `next`/`latest` publish-tag
  selection, plus the Windows/Linux Node 20/22/24 pinned-action matrix.
- Replaced the shell-ambiguous scratch-install section with separate PowerShell
  5.1 and Bash recipes that install the actual local tarball with `--omit=dev`.
- Focused tests were started. `qualityReleasePlumbing` and `packageContents`
  passed. `releaseConsistency` has two expectation-only failures after its
  diagnostic text changed; they need a small test assertion correction before
  final validation. The packed no-Git consumer probes and inventory refresh are
  still pending.

## Checkpoint

This worktree is intentionally dirty and has no commits. Development tools were
installed locally with `HUSKY=0` and a process-local npm cache, so no shared Git
hook configuration was changed. Work is paused while diagnostics fixes take
priority.

## Reboot-pause checkpoint, 2026-09-08

Status: paused during the final native Bash scratch-install check. Do not commit,
push, merge, or resume quality work until the root restarts it.

### Completed since the prior checkpoint

- Added `dist/service/probeCandidate.js`, its thin `scripts/probe-candidate.mjs`
  runner, and `tests/probeCandidate.test.js`. The probe starts only its direct
  stdio child with an isolated absolute profile/config directory, removes
  inherited HTTP auth settings, holds stdin open for modern `server/discover`
  then `tools/list`, bounds stdout at 4 MiB, handles async stdin close, checks
  nonempty valid tool names, and optionally verifies the discovered
  `google-tools-mcp` version.
- Added Husky 9.1.7, lint-staged 15.5.2, and Prettier 3.9.6; scoped formatter
  files/ignores; portable pre-commit/pre-push scripts; and a no-Git/no-dev
  `prepare` path. Added SemVer prerelease `next` versus stable `latest`
  selection, pinned Windows/Linux Node 20/22/24 CI, and candidate plus
  published-registry verification recipes.
- The local packed-consumer gate passed: `{"version":"3.4.6","healthy":true,
  "toolCount":160}`. It packs, installs into a new no-Git `--omit=dev`
  consumer with a scratch npm cache, confirms no production Husky, runs
  prepare, and probes the installed MCP executable.
- The documented PowerShell 5.1 candidate recipe passed on PowerShell
  `5.1.26100.9168` after adding a per-scratch `npm_config_cache`; it installed
  the tarball independently and returned `{"healthy":true,"toolCount":160}`.

### Current native Bash check

- Git Bash is available at `C:\Program Files\Git\bin\bash.exe`, but its
  initial environment lacks `mktemp`. The Bash recipes were revised to create
  a platform-valid temporary directory with Node instead of passing `/tmp` to
  Windows npm, and to use a scratch `npm_config_cache`.
- The first Bash run still read npm's default cache, producing an `EPERM` and
  JSON parser failure. The active final check is verifying the environment
  forwarding to `npm.cmd`, then will rerun the unchanged independent tarball
  install and protocol probe once. No Google API/live action is involved.

### Focused verification already passed

```powershell
npm.cmd test -- --runInBand tests/qualityReleasePlumbing.test.js tests/releaseConsistency.test.js tests/probeCandidate.test.js
npm.cmd run package:consumer-check
```

Results: 3 suites, 20 tests passed; packed consumer returned 3.4.6, healthy,
160 tools. The diagnostics corrections have a separate current handoff in the
diagnostics worktree.

### Final reboot-pause update

The active Bash validation is complete. Git Bash (`C:\Program Files\Git\bin\bash.exe`)
used the documented independent candidate flow with Node-created platform-valid
scratch and `npm.cmd` when available. It packed, installed with `--omit=dev`,
verified the installed version, and the installed executable returned:

```json
{"healthy":true,"toolCount":160}
```

The Bash recipe now selects `npm.cmd` when present, while retaining `npm` on
Unix. This avoids Git Bash's wrapper/output issue on this Windows host. Both
Bash recipes use a Node-created scratch path and local npm cache; the
PowerShell recipes also use a scratch npm cache. Temporary validation scripts
and packed tarballs were removed after the checks.

### Changed files awaiting root review

```text
.github/workflows/publish.yml
.github/workflows/test.yml
.husky/pre-commit
.husky/pre-push
.prettierignore
.prettierrc.json
RELEASING.md
package.json
package-lock.json
scripts/check-release.mjs
scripts/probe-candidate.mjs
scripts/run-prepush.mjs
scripts/verify-consumer-install.mjs
dist/service/probeCandidate.js
tests/probeCandidate.test.js
tests/qualityReleasePlumbing.test.js
tests/releaseConsistency.test.js
```

### Evidence at pause

- Focused quality tests before the final documentation/runner refinements:
  `npm.cmd test -- --runInBand tests/qualityReleasePlumbing.test.js
  tests/releaseConsistency.test.js tests/probeCandidate.test.js` passed,
  3 suites and 20 tests.
- `npm.cmd run package:consumer-check` passed with version 3.4.6, healthy true,
  and toolCount 160.
- Native PowerShell 5.1 candidate recipe passed with the same healthy 160-tool
  result.
- Native Git Bash candidate recipe passed with the same healthy 160-tool
  result.

### Remaining after restart

1. Rerun the focused quality tests because `scripts/probe-candidate.mjs` and
   `RELEASING.md` changed after the previous test run; include a direct thin
   runner assertion if root wants the optional `--expected-version` argument
   independently covered.
2. Regenerate and test the MCP migration inventory from this worktree, then run
   `git diff --check` and review only the listed quality diff.
3. Root owns integration onto the latest diagnostics/version base, full suite,
   package/release gates, CI, publication, and the published-registry recipe.

No commit, push, merge, version/changelog update, global configuration change,
or live Google action was performed.
