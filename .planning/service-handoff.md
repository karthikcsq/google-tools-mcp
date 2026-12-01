# Phase 3 service handoff

Updated: 2026-09-07. Worktree: `.planning/worktrees/service`, branch `codex/http-v4-service`. No commit, push, host configuration, or live Google operation was performed.

## Integration contracts

- Lazy setup entry: `dist/setupCommand.js`, `runSetupCommand(argv, { env, stdout, stderr, deps })`.
- Lazy update entry: `dist/updateCommand.js`, `runUpdateCommand(argv, { env, stdout, stderr, deps })`.
- Setup error envelope: `{ ok: false, error: { code, message } }`; usage exits 2, validation/operational failure exits 1, success exits 0.
- Setup manifest: `dist/service/setupManifest.js`; `readSetupManifest({ configDir })` reads `<configDir>/http-setup-manifest.json` as `{ schemaVersion: 1, profile, transport, selectedClients, updatedAt, supervisor }`.
  - `supervisor` is `null` for stdio and historical/unmanaged HTTP selections.
  - New supervised HTTP setup writes the verified platform supervisor identity string.
  - Managed update rejects unmanaged HTTP with `UNSUPERVISED_HTTP_SETUP` before service or package mutation.

## Implemented

- `httpState` has per-profile directory locks, immutable owner records, process-start identity probes (Linux proc, fixed-argv Windows CIM, macOS ps), guarded stale recovery, and partial-write grace handling. A literal source NUL was removed from `httpLifecycle.js`.
- `httpLifecycle` serializes start/stop/restart; direct child errors and exits clean up only that spawned child; readiness and authenticated discovery share a bounded deadline.
- `service/supervisor` installs, inspects, quiesces, resumes, and removes per-user Task Scheduler, LaunchAgent, or systemd definitions through injected argv runners. Identity is scoped by resolved `configDir` plus profile, preventing default-profile collisions across roots.
- `setupCore` preflights all requested clients before writes, supports protected credential-file inputs, verifies HTTP after platform-supervisor launch, persists transport plus selection metadata, snapshots private credentials/manifest/runtime records, and rolls client/credential/supervisor state back on failure. The interactive default wizard delegates its final provisioning to this core; legacy injected finalizer seams remain for pre-existing tests.
- `updateCore` validates explicit full SemVer targets, stages and scratch-verifies candidate archives before global replacement, marks the package touched before npm install, takes the real lifecycle lock through quiesce/owned stop/update/restart, independently restores each client entry, and reports non-secret rollback detail. It defaults to `runArgv` with the resolved scoped environment when no test runner is injected.
- `updateCheck.compareVersions` now follows SemVer prerelease precedence. `4.0.0-rc.2` outranks `rc.1`, and `4.0.0` outranks its prerelease.
- Documentation: `docs/http-mode.md`, `docs/setup.md`, `docs/update.md`, and docs index. Migration inventory fixture regenerated.

## Validation

Passed with the parent worktree Jest executable (this isolated worktree has no `node_modules`):

```text
node --experimental-vm-modules <parent>/node_modules/jest/bin/jest.js --runInBand \
  tests/mcpMigrationInventory.test.js tests/updateCheck.test.js tests/updateCommand.test.js \
  tests/updateCore.test.js tests/setupCommand.test.js tests/setupCoreRollback.test.js \
  tests/setupWizardCore.test.js tests/serviceSupervisor.test.js tests/httpServiceLock.test.js
```

The focused result was 8 suites and 57 tests passing before the last broader legacy command. The transaction test uses a real directory lifecycle lock and injected package/supervisor commands, proving quiesce precedes owned stop while the lock remains held. Setup/update command tests use isolated fake PATH CLIs and profile directories, without global installation or user-profile mutation. `node --check` passed for changed service modules.

## Remaining integration and limits

- Diagnostics owns `dist/index.js`, `dist/setupInspect.js`, errors, and command dispatch. It should copy or merge the stable setup-manifest helper in its own branch and wire lazy command imports.
- The legacy HTTP lifecycle commands still exist for direct operator use. New HTTP setup uses the supervisor. No automatic transport-default flip was made; stdio remains default until root parity acceptance.
- A full repository suite has not been confirmed in this handoff because the final broader legacy test invocation did not return its Jest summary through the sandbox wrapper. The scoped suites above passed. Re-run the full suite from the integrating worktree after resolving diagnostics overlap.
- `docs/setup.md` and `docs/update.md` document command wiring that depends on root’s dispatch integration.