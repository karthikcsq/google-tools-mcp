// Lightweight setup command parser. Keep this free of config/runtime imports:
// it resolves profile and configDir before loading setupCore.
import * as os from 'node:os';
import * as path from 'node:path';

export const SETUP_ERROR_SCHEMA = Object.freeze({ ok: false, error: { code: 'STRING', message: 'STRING' } });
const PUBLIC_ERROR_BRAND = Symbol.for('google-tools-mcp.command-public-error');

function usage(message) {
    const error = new Error(message);
    error.exitCode = 2;
    error.code = 'USAGE';
    error[PUBLIC_ERROR_BRAND] = true;
    return error;
}

function safeProfile(value) {
    const profile = String(value || 'default').trim() || 'default';
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(profile) || profile === '.' || profile === '..') throw usage('--profile must be a plain profile name.');
    return profile;
}

function readValue(argv, index, flag) {
    const value = argv[index + 1];
    if (!value || String(value).startsWith('--')) throw usage(`${flag} requires a value.`);
    return String(value);
}

export function parseSetupCommandArgs(argv = []) {
    const result = { clients: [], transport: undefined, json: false, dryRun: false, noPrompt: false, repair: false };
    for (let index = 0; index < argv.length; index += 1) {
        const flag = String(argv[index]);
        if (flag === '--json') result.json = true;
        else if (flag === '--dry-run') result.dryRun = true;
        else if (flag === '--no-prompt') result.noPrompt = true;
        else if (flag === '--repair') result.repair = true;
        else if (flag === '--transport') { result.transport = readValue(argv, index, flag); index += 1; }
        else if (flag === '--client') { result.clients.push(readValue(argv, index, flag).toLowerCase()); index += 1; }
        else if (flag === '--profile') { result.profile = safeProfile(readValue(argv, index, flag)); index += 1; }
        else if (flag === '--config-dir') { result.configDir = readValue(argv, index, flag); index += 1; }
        else if (flag === '--credentials-file') { result.credentialsFile = readValue(argv, index, flag); index += 1; }
        else if (flag === '--credentials-env') { result.credentialsEnv = readValue(argv, index, flag); index += 1; }
        else throw usage(`Unknown setup option: ${flag}`);
    }
    if (result.credentialsEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(result.credentialsEnv)) throw usage('--credentials-env must name an environment variable.');
    if (result.credentialsEnv && result.credentialsFile) throw usage('Use either --credentials-file or --credentials-env, not both.');
    if (result.transport && !['http', 'stdio'].includes(result.transport)) throw usage('--transport must be http or stdio.');
    return Object.freeze(result);
}

export function resolveSetupCommandContext(options, { env = process.env, homedir = os.homedir } = {}) {
    const profile = safeProfile(options.profile || env.GOOGLE_MCP_PROFILE || 'default');
    const direct = options.configDir || env.GOOGLE_MCP_CONFIG_DIR;
    const configDir = direct
        ? path.resolve(String(direct))
        : path.join(String(env.XDG_CONFIG_HOME || path.join(homedir(), '.config')), 'google-tools-mcp', profile === 'default' ? '' : profile);
    if (!path.isAbsolute(configDir)) throw usage('--config-dir must resolve to an absolute path.');
    return Object.freeze({ profile, configDir, env: { ...env, GOOGLE_MCP_PROFILE: profile, GOOGLE_MCP_CONFIG_DIR: configDir } });
}

const SAFE_ERROR_CODES = new Set([
    'USAGE', 'INVALID_CONFIG_DIR', 'INVALID_TRANSPORT', 'CREDENTIALS_ENV_MISSING', 'CREDENTIALS_REQUIRED',
    'CREDENTIALS_FILE_UNREADABLE', 'INVALID_CREDENTIALS_FILE', 'UNKNOWN_CLIENT', 'NO_CLIENTS_SELECTED',
    'CLIENT_NOT_INSTALLED', 'CLIENT_INSPECTION_FAILED', 'CLIENT_CONFLICT', 'CLIENT_RECONCILE_FAILED',
    'SERVICE_DISCOVERY_FAILED', 'SUPERVISOR_NOT_INSTALLED', 'SUPERVISOR_OWNERSHIP_UNVERIFIED',
]);

const SAFE_ERROR_MESSAGES = Object.freeze({
    USAGE: 'Invalid setup options.', INVALID_CONFIG_DIR: 'Setup requires an absolute configuration directory.',
    INVALID_TRANSPORT: 'Transport must be stdio or http.', CREDENTIALS_ENV_MISSING: 'The requested credentials environment variable is not set.',
    CREDENTIALS_REQUIRED: 'Protected OAuth credentials are required for setup.', CREDENTIALS_FILE_UNREADABLE: 'Credentials file could not be read.',
    INVALID_CREDENTIALS_FILE: 'Credentials file is not valid OAuth client JSON.', UNKNOWN_CLIENT: 'Selected client is not supported.',
    NO_CLIENTS_SELECTED: 'Select at least one supported client.', CLIENT_NOT_INSTALLED: 'A selected MCP client could not be inspected.',
    CLIENT_INSPECTION_FAILED: 'A selected MCP client configuration could not be inspected.', CLIENT_CONFLICT: 'A selected MCP client has a customized entry. Re-run with --repair to replace it.',
    CLIENT_RECONCILE_FAILED: 'Client configuration could not be reconciled.', SERVICE_DISCOVERY_FAILED: 'The HTTP service did not pass authenticated discovery.',
    SUPERVISOR_NOT_INSTALLED: 'The per-user service supervisor could not be verified.', SUPERVISOR_OWNERSHIP_UNVERIFIED: 'The HTTP service did not prove ownership by the installed supervisor.',
});

function publicError(cause) {
    const code = cause?.[PUBLIC_ERROR_BRAND] ? String(cause?.code || '') : '';
    return { ok: false, error: { code: SAFE_ERROR_CODES.has(code) ? code : 'SETUP_FAILED',
        message: SAFE_ERROR_MESSAGES[code] || 'Setup failed. Inspect local diagnostics for the underlying cause.' } };
}

function emit(value, { stdout, json }) {
    if (!stdout) return;
    if (json) stdout.write(`${JSON.stringify(value)}\n`);
    else if (value.ok) stdout.write(`Setup ${value.dryRun ? 'plan' : 'completed'} for profile ${value.profile || value.plan?.profile}.\n`);
    else stdout.write(`${value.error.code}: ${value.error.message}\n`);
}

export async function runSetupCommand(argv, { env = process.env, stdout, stderr, deps = {}, homedir } = {}) {
    let options;
    try { options = parseSetupCommandArgs(argv); }
    catch (cause) {
        const result = publicError(cause);
        emit(result, { stdout, json: true });
        return { exitCode: 2, result };
    }
    try {
        const context = resolveSetupCommandContext(options, { env, homedir });
        const { runSetupCore, DEFAULT_SETUP_TRANSPORT } = await import('./setupCore.js');
        const result = await runSetupCore({ configDir: context.configDir, profile: context.profile, env: context.env,
            transport: options.transport || DEFAULT_SETUP_TRANSPORT, selectedClients: options.clients, credentialsFile: options.credentialsFile,
            credentialsEnv: options.credentialsEnv, dryRun: options.dryRun, repair: options.repair, deps });
        emit(result, { stdout, json: options.json });
        return { exitCode: 0, result };
    } catch (cause) {
        const result = publicError(cause);
        emit(result, { stdout, json: options.json || options.noPrompt });
        if (!options.json && !options.noPrompt && stderr) stderr.write(`${result.error.code}: ${result.error.message}\n`);
        return { exitCode: cause?.[PUBLIC_ERROR_BRAND] && cause?.exitCode === 2 ? 2 : 1, result };
    }
}
