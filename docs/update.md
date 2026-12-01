# Managed updates

`google-tools-mcp update` is explicit. It never upgrades a package during a
tool call or ordinary server start. The update notice reports the running,
installed, and latest versions within its normal bounded check, then an
operator chooses the target.

```text
google-tools-mcp update --version 3.4.7 --json
google-tools-mcp update --version 4.0.0 --allow-major --json
```

`--version` accepts only a complete SemVer version. Dist-tags such as `latest`,
ranges, and partial versions are rejected before npm staging. A newer major
requires both an explicit target and `--allow-major`; no major migration runs
silently.

Before modifying the global installation, update packs the requested archive
and the installed package, performs an isolated `npm install --omit=dev` of
the candidate, and runs its `--version` and `--help` commands. It then takes the
profile lifecycle lock, quiesces the verified owned HTTP supervisor, stops only
the authenticated state-recorded service, installs the staged archive, and
verifies the installed command again. HTTP replacements must pass supervised
authenticated discovery with the requested version before client entries are
reconciled.

Candidate staging also starts the staged executable twice in disposable
profiles before any global install: once over stdio with an open input stream,
modern `server/discover`, and `tools/list`; then once on an authenticated
loopback HTTP endpoint with the same discovery and tool-list checks. Neither
probe inherits a user HTTP token, port, or no-auth setting, and each can only
terminate the child process it started.

Exact owned client entries and rollback package information are retained in a
private profile backup. A failed replacement restores the old package, attempts
every client restoration independently, and restores the prior supervised
service. The JSON failure object includes non-secret per-component rollback
status.

Historical HTTP registrations with a `null` supervisor in the setup manifest
are preserved but are not eligible for managed update. Re-provision them first:

```text
google-tools-mcp setup --transport http --repair
```
