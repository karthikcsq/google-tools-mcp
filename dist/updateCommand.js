// Lightweight update command parser. It resolves config identity before the
// implementation imports package/config modules.
import { parseSetupCommandArgs, resolveSetupCommandContext } from './setupCommand.js';

const PUBLIC_ERROR_BRAND = Symbol.for('google-tools-mcp.command-public-error');
function usage(message) { const error = new Error(message); error.code = 'USAGE'; error.exitCode = 2; error[PUBLIC_ERROR_BRAND] = true; return error; }

export function parseUpdateCommandArgs(argv = []) {
    const setupCompatible = [];
    const result = { clients: [], json: false, dryRun: false, noPrompt: false, allowMajor: false, targetVersion: undefined };
    for (let index = 0; index < argv.length; index += 1) {
        const flag = String(argv[index]);
        if (flag === '--version') {
            const value = argv[index + 1];
            if (!value || String(value).startsWith('--')) throw usage('--version requires a version.');
            result.targetVersion = String(value); index += 1;
        } else if (flag === '--allow-major') result.allowMajor = true;
        else if (['--json', '--dry-run', '--no-prompt'].includes(flag)) setupCompatible.push(flag);
        else if (['--profile', '--config-dir', '--client'].includes(flag)) {
            const value = argv[++index];
            if (!value || String(value).startsWith('--')) throw usage(`${flag} requires a value.`);
            setupCompatible.push(flag, value);
        } else throw usage(`Unknown update option: ${flag}`);
    }
    const parsed = parseSetupCommandArgs(setupCompatible);
    return Object.freeze({ ...result, clients: parsed.clients, json: parsed.json, dryRun: parsed.dryRun, noPrompt: parsed.noPrompt, profile: parsed.profile, configDir: parsed.configDir });
}

const SAFE_ERROR_CODES = new Set([
    'USAGE', 'INVALID_CONFIG_DIR', 'COMMAND_RUNNER_REQUIRED', 'SETUP_MANIFEST_REQUIRED', 'GLOBAL_INSTALL_NOT_FOUND',
    'GLOBAL_INSTALL_INVALID', 'LATEST_VERSION_UNAVAILABLE', 'INVALID_TARGET_VERSION', 'MAJOR_VERSION_REQUIRES_EXPLICIT_TARGET',
    'MAJOR_VERSION_NOT_ALLOWED', 'UNKNOWN_CLIENT', 'SERVICE_STATE_REQUIRED', 'CLIENT_NOT_INSTALLED',
    'CLIENT_INSPECTION_FAILED', 'CLIENT_CONFLICT', 'PACKAGE_STAGE_FAILED', 'OWNED_SERVICE_STOP_FAILED',
    'UPDATED_SERVICE_VERIFY_FAILED', 'CLIENT_VERIFY_FAILED', 'PROFILE_OWNERSHIP_UNVERIFIED',
    'SUPERVISOR_OWNERSHIP_UNVERIFIED', 'UNSUPERVISED_HTTP_SETUP',
]);
const SAFE_ERROR_MESSAGES = Object.freeze({
    USAGE: 'Invalid update options.', INVALID_CONFIG_DIR: 'Update requires an absolute configuration directory.',
    COMMAND_RUNNER_REQUIRED: 'Update command runner is unavailable.', SETUP_MANIFEST_REQUIRED: 'No managed setup manifest exists for this profile.',
    GLOBAL_INSTALL_NOT_FOUND: 'No global google-tools-mcp installation was found.', GLOBAL_INSTALL_INVALID: 'Global package metadata is invalid.',
    LATEST_VERSION_UNAVAILABLE: 'Could not determine a complete latest package version.', INVALID_TARGET_VERSION: 'The requested version must be a complete SemVer version.',
    MAJOR_VERSION_REQUIRES_EXPLICIT_TARGET: 'Major updates require an explicit target version.', MAJOR_VERSION_NOT_ALLOWED: 'Major updates require --allow-major.',
    UNKNOWN_CLIENT: 'The update client selection is not supported.', SERVICE_STATE_REQUIRED: 'Managed HTTP update requires valid service state.',
    CLIENT_NOT_INSTALLED: 'A selected MCP client is not installed or inspectable.', CLIENT_INSPECTION_FAILED: 'A selected MCP client configuration could not be inspected.',
    CLIENT_CONFLICT: 'A selected MCP client has a customized entry.', PACKAGE_STAGE_FAILED: 'The staged package did not pass verification.',
    OWNED_SERVICE_STOP_FAILED: 'The owned HTTP service could not be stopped.', UPDATED_SERVICE_VERIFY_FAILED: 'The updated service did not pass verification.',
    CLIENT_VERIFY_FAILED: 'An updated client entry did not pass verification.', PROFILE_OWNERSHIP_UNVERIFIED: 'The setup manifest belongs to a different profile.',
    SUPERVISOR_OWNERSHIP_UNVERIFIED: 'The managed HTTP supervisor could not be verified.', UNSUPERVISED_HTTP_SETUP: 'This HTTP setup must be reprovisioned with supervision before managed update.',
});
function publicRollback(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const status = (candidate, allowed, fallback) => allowed.has(candidate) ? candidate : fallback;
    const packageStatus = status(value.package, new Set(['not-needed', 'restored', 'restore-failed']), 'unknown');
    const serviceStatus = status(value.service, new Set(['not-needed', 'restored', 'restore-failed', 'rollback-quiesce-failed', 'rollback-stop-failed', 'restore-failed-after-stop-failure', 'supervisor-resumed', 'supervisor-resume-failed']), 'unknown');
    const clients = Array.isArray(value.clients) ? value.clients.slice(0, 2).map((item) => ({
        client: item?.client === 'Codex' || item?.client === 'Claude Code' ? item.client : 'unknown', restored: Boolean(item?.restored),
    })) : [];
    return { package: packageStatus, service: serviceStatus, clients };
}
function publicError(cause) {
    const code = cause?.[PUBLIC_ERROR_BRAND] ? String(cause?.code || '') : '';
    return { ok: false, error: { code: SAFE_ERROR_CODES.has(code) ? code : 'UPDATE_FAILED',
        message: SAFE_ERROR_MESSAGES[code] || 'Update failed. Inspect local diagnostics for the underlying cause.',
        ...(cause?.[PUBLIC_ERROR_BRAND] && cause?.rollback ? { rollback: publicRollback(cause.rollback) } : {}) } };
}
function emit(result, { stdout, json }) { if (stdout) stdout.write(json ? `${JSON.stringify(result)}\n` : result.ok ? `Update ${result.status}.\n` : `${result.error.code}: ${result.error.message}\n`); }

export async function runUpdateCommand(argv, { env = process.env, stdout, stderr, deps = {}, homedir } = {}) {
    let options;
    try { options = parseUpdateCommandArgs(argv); }
    catch (cause) { const result = publicError(cause); emit(result, { stdout, json: true }); return { exitCode: 2, result }; }
    try {
        const context = resolveSetupCommandContext(options, { env, homedir });
        const { runUpdateCore } = await import('./updateCore.js');
        const result = await runUpdateCore({ configDir: context.configDir, profile: context.profile, env: context.env,
            targetVersion: options.targetVersion, allowMajor: options.allowMajor, selectedClients: options.clients, dryRun: options.dryRun, deps });
        emit(result, { stdout, json: options.json });
        return { exitCode: 0, result };
    } catch (cause) {
        const result = publicError(cause);
        emit(result, { stdout, json: options.json || options.noPrompt });
        if (!options.json && !options.noPrompt && stderr) stderr.write(`${result.error.code}: ${result.error.message}\n`);
        return { exitCode: cause?.[PUBLIC_ERROR_BRAND] && cause?.exitCode === 2 ? 2 : 1, result };
    }
}
