# Setup and profile provisioning

`google-tools-mcp setup` keeps stdio as the default transport. Select HTTP only
when one local supervised process should serve the chosen profile. Both the
interactive wizard and the option-based command use the same transaction:

1. inspect every selected client and detect conflicts before changing files;
2. provision or verify credentials in the profile directory;
3. for HTTP, install the per-user supervisor and require authenticated
   discovery from its process;
4. reconcile client registrations, persist the effective transport, and record
   the selected client labels in `http-setup-manifest.json`.

If a later step fails, setup restores captured client entries, protected
credentials, transport selection, and its owned supervisor files. Its private
recovery records are never printed.

## Noninteractive setup

```text
google-tools-mcp setup --no-prompt --json --profile work --transport stdio --client codex
google-tools-mcp setup --no-prompt --json --config-dir /absolute/profile --transport http --client claude --repair
```

Supported options are `--profile`, `--config-dir`, `--transport stdio|http`,
one or more `--client codex|claude`, `--repair`, `--dry-run`, and `--json`.
`--dry-run` makes no changes. Explicit selected clients must be installed and
inspectable; setup never silently configures only some of them.

To provision OAuth client JSON without placing a secret in a command line, use
one of these paths:

```text
google-tools-mcp setup --credentials-file /absolute/credentials.json ...
google-tools-mcp setup --credentials-env GOOGLE_MCP_CREDENTIALS_FILE ...
```

`GOOGLE_MCP_CREDENTIALS_FILE` contains the path to the JSON file, never JSON
contents. Setup copies validated OAuth client JSON to the protected profile
file. Noninteractive errors use the fixed JSON envelope
`{"ok":false,"error":{"code":"...","message":"..."}}`; usage errors exit
2, operational validation errors exit 1, and success exits 0.

The manifest is selection metadata, not a secret. Its stable fields are
`schemaVersion`, `profile`, `transport`, `selectedClients`, `updatedAt`, and
`supervisor`. `supervisor` is `null` for stdio and historical unmanaged HTTP;
new supervised HTTP setup stores the platform identity string only after the
health and ownership checks succeed.
