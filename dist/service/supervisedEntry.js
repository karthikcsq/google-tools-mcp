// Entry point used by Task Scheduler, LaunchAgent, and systemd. It receives a
// path to a non-secret runtime file, applies a small allowlist of service
// environment values, then imports the normal foreground `serve` command.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const ALLOWED_ENVIRONMENT_KEYS = new Set([
    'GOOGLE_MCP_TRANSPORT', 'GOOGLE_MCP_PROFILE', 'GOOGLE_MCP_CONFIG_DIR',
    'GOOGLE_MCP_PORT', 'GOOGLE_MCP_ENDPOINT', 'GOOGLE_MCP_HTTP_HOST',
    'GOOGLE_MCP_HTTP_NO_AUTH', 'GOOGLE_MCP_HTTP_ALLOWED_ORIGINS',
    'SERVICE_ACCOUNT_PATH', 'GOOGLE_IMPERSONATE_USER', 'GOOGLE_MCP_SERVICE_SUPERVISOR',
]);

function configPathFromArgv(argv) {
    const index = argv.indexOf('--config');
    const value = index === -1 ? '' : String(argv[index + 1] || '');
    if (!path.isAbsolute(value)) throw new Error('Supervised service requires an absolute --config path.');
    return path.resolve(value);
}

const runtimePath = configPathFromArgv(process.argv);
const runtime = JSON.parse(await fs.readFile(runtimePath, 'utf8'));
if (!runtime || runtime.schemaVersion !== 1 || !path.isAbsolute(runtime.entryPath) || !runtime.environment || typeof runtime.environment !== 'object') {
    throw new Error('Supervised service runtime configuration is invalid.');
}
for (const [key, value] of Object.entries(runtime.environment)) {
    if (ALLOWED_ENVIRONMENT_KEYS.has(key) && typeof value === 'string') process.env[key] = value;
}
process.argv = [process.execPath, runtime.entryPath, 'serve'];
await import(pathToFileURL(runtime.entryPath).href);
