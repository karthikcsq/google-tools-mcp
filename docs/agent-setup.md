# Set up Google Workspace tools from an agent

Install with `npm install -g google-tools-mcp`. Install the target client CLI on PATH. Ask the Google Cloud project owner to enable the Workspace APIs they intend to use, configure the consent screen and download a **Desktop app** OAuth client JSON. See the [OAuth guide](production-oauth.md).

Run setup on the machine that will host the server. This example selects both clients and adds Contacts read-only scope to the next full consent request. Enable the People API in the Google Cloud project for Contacts access. 

```sh
google-tools-mcp setup --non-interactive --oauth-client /private/desktop.json \
  --profile work --client claude --client codex --transport stdio --service contacts --json
```

| Flag | Environment equivalent | Value |
| --- | --- | --- |
| `--non-interactive` | `GOOGLE_MCP_NON_INTERACTIVE=1` | Piped stdin also selects unattended setup. |
| `--oauth-client` | `GOOGLE_MCP_OAUTH_CLIENT` | Desktop client JSON path. Alternatively supply both credential fields. |
| `--client-id`, `--client-secret` | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Prefer a file or environment for secrets. |
| `--profile` | `GOOGLE_MCP_PROFILE` | Optional named profile. Omit for the standard config directory. |
| `--client` | `GOOGLE_MCP_CLIENTS` | Required. The alias `claude-code` selects Claude. Repeat or comma-separate `claude` and `codex`. |
| `--transport` | `GOOGLE_MCP_TRANSPORT` | Required. `stdio` launches per client. `http` starts or attaches to a shared local service. |
| `--port` | `GOOGLE_MCP_PORT` | Optional shared HTTP port. |
| `--service` | `GOOGLE_MCP_SERVICES` | Optional `contacts`. |
| `--json` | `GOOGLE_MCP_JSON=1` | Write the result to stdout. |

Omitting optional port or Contacts inputs removes their stored overrides. Each client CLI owns its config formatting. Switching profiles replaces its google entry and reports the former stdio profile in `replacedProfile`.

Setup exits 0 with `{ok,changes,clients,replacedProfile,next,summary}` on success. A converged rerun has an empty `changes` array. It exits 1 on failure and writes `{ok:false,error,input?,changes?}` to stderr. A registration failure restores the previous profile settings and stops a service started by that attempt. The error lists completed changes, including clients already registered. Correct the named inputs and rerun. Consent is separate. For authenticated Codex HTTP, make the profile's private bearer token available to the Codex launcher as `GOOGLE_MCP_HTTP_TOKEN`. See [shared HTTP setup](http-mode.md#codex).

Keep the same profile for the remaining commands (PowerShell uses `$env:GOOGLE_MCP_PROFILE = 'work'`).

```sh
export GOOGLE_MCP_PROFILE=work
google-tools-mcp auth start
```

Give the account owner the returned `authorizationUrl` and `expiresAt` deadline. Approve within 60 minutes of `auth start` and run `auth complete` promptly before `expiresAt`, because Google's short-lived authorization code can expire earlier with `invalid_grant`. Use the same version for `auth start` and `auth complete` (pin it when using `npx -y`), because 4.0.0 can reject and delete a 60-minute record as invalid. They sign in, review the scopes, and save the full redirect URL to a private file. Complete the flow on the original host with the returned flow ID. Treat the redirect as a secret.

```sh
google-tools-mcp auth complete FLOW_ID --file /private/redirect.txt
google-tools-mcp doctor --json
```

After doctor reports healthy, reopen the client, list the server's tools, then invoke a read-only tool such as `listDriveFiles` against the intended account. This checks that the registered client can actually reach Google.

Related issues [#154](https://github.com/karthikcsq/google-tools-mcp/issues/154) and [#155](https://github.com/karthikcsq/google-tools-mcp/issues/155).
