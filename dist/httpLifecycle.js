import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { canonicalizeOrigins, isLoopbackHost, resolveHttpAuthConfig } from './httpAuth.js';
import { connectModernHttpClient } from './httpClient.js';
import {
    acquireHttpServiceStartLock, ensureHttpToken, getHttpStatePaths, isProcessAlive, publishHttpState,
    readHttpState, removeHttpState,
} from './httpState.js';
const packageVersion = createRequire(import.meta.url)('../package.json').version;

export const HTTP_OPERATIONS_DOC_URL = 'https://github.com/karthikcsq/google-tools-mcp/blob/main/docs/http-mode.md';
export const DEFAULT_HTTP_PORT = 3939;
export const DEFAULT_HTTP_ENDPOINT = '/mcp';

function validPort(value) {
    const port = Number(value || DEFAULT_HTTP_PORT);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
        throw new Error('GOOGLE_MCP_PORT must be an integer from 1 through 65535.');
    }
    return port;
}

function validEndpoint(value) {
    const endpoint = String(value || DEFAULT_HTTP_ENDPOINT).trim();
    if (!endpoint.startsWith('/') || endpoint.includes('?') || endpoint.includes('#')) {
        throw new Error('GOOGLE_MCP_ENDPOINT must be an absolute URL path without a query or fragment.');
    }
    // The HTTP facade routes by comparing an incoming request's *parsed*
    // pathname (new URL(request.url).pathname, which every real HTTP client
    // -- including this project's own probeMcpIdentity/waitForHttpService --
    // already normalizes before the request ever hits the wire) against this
    // configured endpoint used raw. A value that isn't already in its own
    // canonical form (dot-segments like "/a/../mcp", internal whitespace,
    // double slashes, ...) would route and probe against two different
    // strings that happen to describe the same resource on paper but never
    // match at request time: the service would bind the port successfully
    // and then fail its own readiness probe with a 404, or a real client
    // could get routed to the wrong place. Reject anything that doesn't
    // already equal its own canonical URL pathname instead of silently
    // rewriting it, so an accepted value is guaranteed to work end to end
    // (finding 23).
    const canonical = new URL(endpoint, 'http://placeholder').pathname;
    if (canonical !== endpoint) {
        throw new Error(`GOOGLE_MCP_ENDPOINT '${endpoint}' does not match its own canonical URL path ('${canonical}'). Use the canonical form directly (no dot-segments, internal whitespace, or repeated slashes).`);
    }
    return endpoint;
}

function validProfile(value) {
    const profile = String(value || 'default').trim() || 'default';
    if (profile === '.' || profile === '..' || /[\\/]/.test(profile)) {
        throw new Error('GOOGLE_MCP_PROFILE must be a plain profile name without path separators.');
    }
    return profile;
}

export function resolveHttpServiceConfig(env = process.env) {
    const auth = resolveHttpAuthConfig(env);
    if (!isLoopbackHost(auth.host)) {
        throw new Error('Refusing to start: shared HTTP service mode is loopback-only until TLS and remote deployment authentication are supported.');
    }
    const port = validPort(env.GOOGLE_MCP_PORT);
    const endpoint = validEndpoint(env.GOOGLE_MCP_ENDPOINT);
    const profile = validProfile(env.GOOGLE_MCP_PROFILE);
    const urlHost = auth.host.includes(':') && !auth.host.startsWith('[') ? `[${auth.host}]` : auth.host;
    return Object.freeze({
        ...auth, port, endpoint, profile,
        url: `http://${urlHost}:${port}${endpoint}`,
    });
}

/** The HTTP configuration that setup may recommend once transport parity is accepted. */
export function getRecommendedHttpConfiguration(env = process.env) {
    const config = resolveHttpServiceConfig(env);
    return Object.freeze({ transport: 'http', profile: config.profile, url: config.url, host: config.host,
        port: config.port, endpoint: config.endpoint, authenticated: !config.noAuth });
}

export async function probeMcpIdentity(url, token, { fetchImpl = globalThis.fetch, timeoutMs = 5_000 } = {}) {
    const client = await connectModernHttpClient(url, { token, fetchImpl, timeoutMs });
    try {
        const response = await client.discover({ timeout: timeoutMs, maxTotalTimeout: timeoutMs });
        const identity = response?._meta?.['io.modelcontextprotocol/serverInfo'];
        if (!identity || typeof identity.name !== 'string' || typeof identity.version !== 'string') {
            throw new Error('Authenticated MCP discovery did not return server identity metadata.');
        }
        return Object.freeze({ identity: { name: identity.name, version: identity.version }, discovery: response });
    } finally {
        await client.close();
    }
}

export async function probeHealth(url, token, { fetchImpl = globalThis.fetch, timeoutMs = 5_000 } = {}) {
    const healthUrl = new URL('/healthz', url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetchImpl(healthUrl, {
            headers: token ? { authorization: `Bearer ${token}` } : {}, signal: controller.signal,
        });
        if (!response.ok) return Object.freeze({ ok: false, status: response.status });
        const body = await response.json();
        return Object.freeze({ ok: body?.status === 'ok', pid: Number(body?.pid), status: response.status });
    } finally { clearTimeout(timer); }
}

export async function getHttpServiceStatus({ configDir, env = process.env, fetchImpl = globalThis.fetch, kill = process.kill, timeoutMs = 5_000 } = {}) {
    const authConfig = resolveHttpAuthConfig(env);
    const tokenInfo = authConfig.noAuth
        ? { token: null, source: 'disabled' }
        : await ensureHttpToken({ configDir, env, create: false });
    let state;
    try { state = await readHttpState({ configDir }); }
    catch {
        return Object.freeze({ healthy: false, state: null, tokenSource: tokenInfo.source, diagnostic: 'invalid-state' });
    }
    if (!state) return Object.freeze({ healthy: false, state: null, tokenSource: tokenInfo.source, diagnostic: 'not-running' });
    if (!isProcessAlive(state.pid, { kill })) {
        await removeHttpState({ configDir, expectedPid: state.pid });
        return Object.freeze({ healthy: false, state, tokenSource: tokenInfo.source, diagnostic: 'stale-state' });
    }
    if (!tokenInfo.token && !authConfig.noAuth) {
        return Object.freeze({ healthy: false, state, tokenSource: tokenInfo.source, diagnostic: 'token-missing' });
    }
    try {
        const [{ identity }, health] = await Promise.all([
            probeMcpIdentity(state.url, tokenInfo.token, { fetchImpl, timeoutMs }),
            probeHealth(state.url, tokenInfo.token, { fetchImpl, timeoutMs }),
        ]);
        const healthy = identity.name === 'google-tools-mcp' && health.ok && health.pid === state.pid;
        return Object.freeze({ healthy, state, identity, health, tokenSource: tokenInfo.source,
            diagnostic: healthy ? 'healthy' : 'unexpected-service' });
    } catch {
        return Object.freeze({ healthy: false, state, tokenSource: tokenInfo.source, diagnostic: 'unreachable-or-unauthorized' });
    }
}

export async function waitForHttpService({
    configDir, env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 45_000,
    expectedStartIdentity, expectedVersion = packageVersion, onProgress, pollMs = 150, abortSignal,
} = {}) {
    const deadline = Date.now() + timeoutMs;
    let last;
    let nextProgressAt = Date.now();
    while (Date.now() < deadline) {
        if (abortSignal?.aborted) return Object.freeze({ healthy: false, diagnostic: 'spawn-error' });
        const remainingMs = Math.max(1, deadline - Date.now());
        // eslint-disable-next-line no-await-in-loop -- readiness polling is sequential by definition.
        last = await getHttpServiceStatus({ configDir, env, fetchImpl, timeoutMs: Math.min(5_000, remainingMs) });
        const matchesStart = !expectedStartIdentity || last.state?.startIdentity === expectedStartIdentity;
        const matchesVersion = !expectedVersion || (last.state?.version === expectedVersion && last.identity?.version === expectedVersion);
        if (last.healthy && matchesStart && matchesVersion) return last;
        if (last.healthy && expectedStartIdentity && last.state?.startIdentity !== expectedStartIdentity) {
            last = Object.freeze({ ...last, healthy: false, diagnostic: 'start-identity-mismatch' });
        }
        if (last.healthy && !matchesVersion) {
            last = Object.freeze({ ...last, healthy: false, diagnostic: 'version-mismatch' });
        }
        if (Date.now() >= nextProgressAt) {
            onProgress?.({ phase: 'waiting-for-readiness', diagnostic: last?.diagnostic || 'not-running', deadline });
            nextProgressAt = Date.now() + 5_000;
        }
        // eslint-disable-next-line no-await-in-loop -- avoid a hot poll loop.
        await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    return last || Object.freeze({ healthy: false, diagnostic: 'startup-timeout' });
}

export function getHttpServiceConfigurationDifferences(existing, config, expectedVersion = packageVersion) {
    const differences = [];
    for (const key of ['host', 'port', 'endpoint', 'profile']) {
        if (existing.state?.[key] !== config[key]) {
            differences.push(`${key}: running ${existing.state?.[key] ?? 'unknown'}, requested ${config[key]}`);
        }
    }
    // The live process may keep answering requests either way -- a no-auth
    // server ignores a bearer token instead of rejecting it -- so this can
    // only be caught by comparing the published, non-secret auth mode, not by
    // a request outcome. See finding 12.
    if (Boolean(existing.state?.noAuth) !== Boolean(config.noAuth)) {
        differences.push(`auth mode: running ${existing.state?.noAuth ? 'no-auth' : 'bearer-token'}, requested ${config.noAuth ? 'no-auth' : 'bearer-token'}`);
    }
    // The live handler's browser-Origin allowlist is applied once at
    // startup and never reread; a request outcome can't reveal it (a
    // no-auth or still-correctly-authenticated server answers the
    // readiness probe either way), so only comparing the persisted,
    // canonicalized list catches a stale origin policy still being
    // enforced by an otherwise-healthy running process (finding 18).
    const existingOrigins = canonicalizeOrigins(existing.state?.allowedOrigins);
    const requestedOrigins = canonicalizeOrigins(config.allowedOrigins);
    if (existingOrigins.join('\0') !== requestedOrigins.join('\0')) {
        differences.push(`allowed origins: running [${existingOrigins.join(', ') || '(none)'}], requested [${requestedOrigins.join(', ') || '(none)'}]`);
    }
    if (existing.identity?.name !== 'google-tools-mcp') {
        differences.push(`identity: running ${existing.identity?.name || 'unknown'}`);
    }
    if (existing.state?.version !== expectedVersion || existing.identity?.version !== expectedVersion) {
        differences.push(`version: running ${existing.state?.version || 'unknown'}/${existing.identity?.version || 'unknown'}, requested ${expectedVersion}`);
    }
    return differences;
}

export function assertHttpServiceConfigurationMatch(existing, config, expectedVersion = packageVersion) {
    const differences = getHttpServiceConfigurationDifferences(existing, config, expectedVersion);
    if (differences.length) {
        throw new Error(`Running shared HTTP service does not match requested configuration (${differences.join('; ')}). Stop/restart it explicitly.`);
    }
}

const STARTUP_DIAGNOSTIC_MAX_BYTES = 8 * 1024;

function readStartupDiagnostic(filePath) {
    try {
        const content = fs.readFileSync(filePath, 'utf8').trim();
        return content ? content.slice(-STARTUP_DIAGNOSTIC_MAX_BYTES) : '';
    } catch {
        return '';
    }
}

function cleanupSpawnedChild(child) {
    // `child` came directly from this start attempt. We never signal a PID
    // read from state here, so timeout cleanup cannot touch another listener.
    if (child?.exitCode === null && !child.killed) {
        try { child.kill('SIGTERM'); } catch { /* best effort for our direct child */ }
    }
}

export async function startHttpService({
    configDir, env = process.env, launch, spawnImpl = spawn, fetchImpl = globalThis.fetch,
    timeoutMs = 45_000, lockTimeoutMs = timeoutMs, expectedVersion = packageVersion,
    onProgress, acquireLock = acquireHttpServiceStartLock, heldLock,
} = {}) {
    const config = resolveHttpServiceConfig(env);
    const ownsLock = !heldLock;
    const lock = heldLock || await acquireLock({ configDir, timeoutMs: lockTimeoutMs, onWait: (detail) => onProgress?.({ phase: 'waiting-for-start-lock', ...detail }) });
    try {
        onProgress?.({ phase: 'start-lock-acquired', startIdentity: lock.startIdentity });
        const existing = await getHttpServiceStatus({ configDir, env, fetchImpl });
        if (existing.healthy) {
            assertHttpServiceConfigurationMatch(existing, config, expectedVersion);
            return Object.freeze({ status: 'attached', ...existing });
        }
        await ensureHttpToken({ configDir, env });
        const command = launch?.command || process.execPath;
        const args = [...(launch?.args || []), 'serve'];
    // stdio: 'ignore' used to discard the detached child's own startup
    // diagnostics entirely -- including the actionable "FATAL: Port ... Set
    // GOOGLE_MCP_PORT ..." message dist/index.js writes straight to stderr on
    // EADDRINUSE -- so a port collision only ever surfaced here as a generic
    // readiness-timeout error with no indication of why (finding 21).
    // Redirect the child's stderr to a private, per-attempt temp file
    // instead. The OS duplicates the file descriptor into the child at spawn
    // time, so this process can close its own copy immediately afterward
    // without touching the child's ability to keep writing to it -- which
    // matters once the child is unref()'d and expected to keep running as a
    // long-lived detached service after this process exits.
        const startupLogPath = path.join(os.tmpdir(), `google-tools-mcp-start-${process.pid}-${randomBytes(6).toString('hex')}.log`);
        const startupLogFd = fs.openSync(startupLogPath, 'w');
        let child;
        let spawnError;
        let childExit;
        const spawnAbort = new AbortController();
        try {
            onProgress?.({ phase: 'spawning-service', startIdentity: lock.startIdentity });
            child = spawnImpl(command, args, {
                detached: true,
                windowsHide: true,
                stdio: ['ignore', 'ignore', startupLogFd],
                env: {
                    ...env,
                    GOOGLE_MCP_TRANSPORT: 'http',
                    GOOGLE_MCP_PORT: String(config.port),
                    GOOGLE_MCP_ENDPOINT: config.endpoint,
                    GOOGLE_MCP_HTTP_HOST: config.host,
                    GOOGLE_MCP_SERVICE_START_IDENTITY: lock.startIdentity,
                },
            });
            child?.once?.('error', (error) => {
                spawnError = error;
                spawnAbort.abort();
            });
            child?.once?.('exit', (code, signal) => {
                childExit = { code, signal };
                spawnAbort.abort();
            });
        } catch (error) {
            try { fs.unlinkSync(startupLogPath); } catch { /* best-effort cleanup */ }
            const launchError = new Error(`Could not launch the shared HTTP service (${error?.code || 'spawn-failed'}). Check the configured executable and service installation.`);
            launchError.code = error?.code || 'HTTP_SERVICE_SPAWN_FAILED';
            throw launchError;
        } finally {
            fs.closeSync(startupLogFd);
        }
        const status = await waitForHttpService({ configDir, env, fetchImpl, timeoutMs,
            expectedStartIdentity: lock.startIdentity, onProgress, abortSignal: spawnAbort.signal });
        if (spawnError || childExit) {
            cleanupSpawnedChild(child);
            const diagnostic = readStartupDiagnostic(startupLogPath);
            try { fs.unlinkSync(startupLogPath); } catch { /* best-effort cleanup */ }
            const launchError = new Error(spawnError
                ? `Could not launch the shared HTTP service (${spawnError.code || 'spawn-failed'}). Check the configured executable and service installation.`
                : `Shared HTTP service exited before readiness (${childExit.code ?? childExit.signal ?? 'unknown'}).${diagnostic ? ` ${diagnostic}` : ''}`);
            launchError.code = spawnError?.code || 'HTTP_SERVICE_SPAWN_FAILED';
            throw launchError;
        }
        if (!status.healthy) {
            cleanupSpawnedChild(child);
            const diagnostic = readStartupDiagnostic(startupLogPath);
            try { fs.unlinkSync(startupLogPath); } catch { /* best-effort cleanup */ }
            throw new Error(`Shared HTTP service did not become healthy (${status.diagnostic}).` +
                (diagnostic ? ` ${diagnostic}` : '') + ` See ${HTTP_OPERATIONS_DOC_URL}`);
        }
        assertHttpServiceConfigurationMatch(status, config, expectedVersion);
        try { fs.unlinkSync(startupLogPath); } catch { /* best-effort cleanup */ }
        child.unref?.();
        return Object.freeze({ status: 'started', ...status });
    } finally {
        if (ownsLock) await lock.release();
    }
}

export async function stopHttpService({
    configDir, env = process.env, fetchImpl = globalThis.fetch, kill = process.kill, timeoutMs = 10_000,
    lockTimeoutMs = 45_000, acquireLock = acquireHttpServiceStartLock, heldLock,
} = {}) {
    if (!heldLock) {
        const lock = await acquireLock({ configDir, timeoutMs: lockTimeoutMs });
        try { return await stopHttpService({ configDir, env, fetchImpl, kill, timeoutMs, lockTimeoutMs, acquireLock, heldLock: lock }); }
        finally { await lock.release(); }
    }
    const state = await readHttpState({ configDir }).catch(() => null);
    if (!state) return Object.freeze({ status: 'not-running' });
    if (!isProcessAlive(state.pid, { kill })) {
        await removeHttpState({ configDir, expectedPid: state.pid });
        return Object.freeze({ status: 'stale-state-removed', state });
    }
    const ownership = await getHttpServiceStatus({ configDir, env, fetchImpl, kill });
    // A live, still-recorded process whose *authenticated* probe fails --
    // as opposed to one we never had any credential to try -- is most likely
    // our own managed server still running under a bearer token that changed
    // underneath it (rotation), not a foreign process. Deleting the state
    // record here would strand a healthy process with no PID/URL record left
    // to stop or restart it by. Preserve the record instead so the operator
    // can retry with the right token. See finding 8; contrast with the
    // 'never signals a live foreign or unauthenticated pid' test below, which
    // has no token at all (diagnostic 'token-missing') and keeps the original
    // deletion behavior because there is nothing to indicate the process is ours.
    if (!ownership.healthy && ownership.diagnostic === 'unreachable-or-unauthorized' && ownership.state?.pid === state.pid) {
        return Object.freeze({ status: 'auth-mismatch', state, diagnostic: ownership.diagnostic });
    }
    if (!ownership.healthy || ownership.state?.pid !== state.pid) {
        await removeHttpState({ configDir, expectedPid: state.pid });
        return Object.freeze({ status: 'foreign-or-unverified', state, diagnostic: ownership.diagnostic });
    }
    try { kill(state.pid, 'SIGTERM'); }
    catch (error) {
        if (error?.code !== 'ESRCH') throw error;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && isProcessAlive(state.pid, { kill })) {
        // eslint-disable-next-line no-await-in-loop -- process termination polling is sequential.
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const stopped = !isProcessAlive(state.pid, { kill });
    if (stopped) await removeHttpState({ configDir, expectedPid: state.pid });
    return Object.freeze({ status: stopped ? 'stopped' : 'stop-timeout', state });
}

const CONFIRMED_STOPPED_STATUSES = new Set(['stopped', 'stale-state-removed', 'not-running']);

export async function restartHttpService({
    configDir, timeoutMs = 45_000, lockTimeoutMs = timeoutMs, acquireLock = acquireHttpServiceStartLock, heldLock, ...options
} = {}) {
    const ownsLock = !heldLock;
    const lock = heldLock || await acquireLock({ configDir, timeoutMs: lockTimeoutMs });
    try {
    const stopped = await stopHttpService({ ...options, configDir, timeoutMs: Math.min(timeoutMs, 10_000), lockTimeoutMs, acquireLock, heldLock: lock });
    // Only start a replacement once the previous process is confirmed gone.
    // 'auth-mismatch' and 'foreign-or-unverified' both mean the requested stop
    // did not happen (see finding 8); starting anyway on top of an
    // unconfirmed stop could spawn a second instance or silently attach to
    // the wrong one. Preserve the well-known 'stop-timeout' status for that
    // specific case and use 'stop-incomplete' for the others.
    if (!CONFIRMED_STOPPED_STATUSES.has(stopped.status)) {
        return Object.freeze({ status: stopped.status === 'stop-timeout' ? 'stop-timeout' : 'stop-incomplete', stopped });
    }
    const started = await startHttpService({ ...options, configDir, timeoutMs, lockTimeoutMs, acquireLock, heldLock: lock });
    return Object.freeze({ status: 'restarted', stopped, started });
    } finally {
        if (ownsLock) await lock.release();
    }
}

async function supervisorOperations(operations) {
    return operations || import('./service/supervisor.js');
}

/** Public lifecycle entry point for an installed per-user supervisor. The
 * ordinary low-level stop intentionally does not alter a manager because setup
 * and update hold their own transaction lock. CLI dispatch should use this
 * helper so LaunchAgent KeepAlive/Task Scheduler cannot immediately relaunch
 * a process the user explicitly stopped. */
export async function stopSupervisedHttpService({
    configDir, env = process.env, profile = resolveHttpServiceConfig(env).profile,
    run, homedir, supervisorOps, ...options
} = {}) {
    const manager = await supervisorOperations(supervisorOps);
    const inspected = await manager.inspectSupervisor({ configDir, profile, env, run, homedir });
    if (inspected.status !== 'installed') return stopHttpService({ configDir, env, ...options });
    await manager.quiesceSupervisor({ configDir, profile, env, run, homedir });
    const stopped = await stopHttpService({ configDir, env, ...options });
    return Object.freeze({ ...stopped, supervisor: 'quiesced', supervisorName: inspected.name });
}

/** Resume an existing owned supervisor instead of launching a detached second
 * service. Used by public `start` and after a successful supervised restart. */
export async function startSupervisedHttpService({
    configDir, env = process.env, profile = resolveHttpServiceConfig(env).profile,
    run, homedir, supervisorOps, timeoutMs = 45_000, expectedVersion = packageVersion, ...options
} = {}) {
    const manager = await supervisorOperations(supervisorOps);
    const inspected = await manager.inspectSupervisor({ configDir, profile, env, run, homedir });
    if (inspected.status !== 'installed') return startHttpService({ configDir, env, timeoutMs, expectedVersion, ...options });
    await manager.resumeSupervisor({ configDir, profile, env, run, homedir });
    const service = await waitForHttpService({ configDir, env, timeoutMs, expectedVersion });
    if (!service.healthy) throw new Error('The installed HTTP supervisor did not produce a healthy service.');
    return Object.freeze({ status: 'started-by-supervisor', ...service, supervisor: inspected.name });
}

/** Restart under the existing manager when one is installed. All manager and
 * PID work is serialized under the same lifecycle lock. */
export async function restartSupervisedHttpService({
    configDir, env = process.env, profile = resolveHttpServiceConfig(env).profile,
    run, homedir, supervisorOps, timeoutMs = 45_000, lockTimeoutMs = timeoutMs,
    acquireLock = acquireHttpServiceStartLock, ...options
} = {}) {
    const lock = await acquireLock({ configDir, timeoutMs: lockTimeoutMs });
    try {
        const manager = await supervisorOperations(supervisorOps);
        const inspected = await manager.inspectSupervisor({ configDir, profile, env, run, homedir });
        if (inspected.status !== 'installed') {
            return restartHttpService({ configDir, env, timeoutMs, lockTimeoutMs, acquireLock, ...options, heldLock: lock });
        }
        await manager.quiesceSupervisor({ configDir, profile, env, run, homedir });
        const stopped = await stopHttpService({ configDir, env, timeoutMs: Math.min(timeoutMs, 10_000), lockTimeoutMs, acquireLock, heldLock: lock, ...options });
        if (!CONFIRMED_STOPPED_STATUSES.has(stopped.status)) {
            // Return the supervisor to service if ownership could not prove a
            // stop; it remains the only manager for this profile.
            await manager.resumeSupervisor({ configDir, profile, env, run, homedir }).catch(() => {});
            return Object.freeze({ status: stopped.status === 'stop-timeout' ? 'stop-timeout' : 'stop-incomplete', stopped, supervisor: inspected.name });
        }
        await manager.resumeSupervisor({ configDir, profile, env, run, homedir });
        const service = await waitForHttpService({ configDir, env, timeoutMs, expectedVersion: packageVersion });
        if (!service.healthy) throw new Error('The restarted HTTP supervisor did not produce a healthy service.');
        return Object.freeze({ status: 'restarted-by-supervisor', stopped, started: service, supervisor: inspected.name });
    } finally {
        await lock.release();
    }
}

export function createPublishedState(config, {
    pid = process.pid, version, startedAt = new Date().toISOString(),
    startIdentity = process.env.GOOGLE_MCP_SERVICE_START_IDENTITY,
    supervisor = process.env.GOOGLE_MCP_SERVICE_SUPERVISOR,
} = {}) {
    return {
        pid, port: config.port, host: config.host, endpoint: config.endpoint, startedAt, version, profile: config.profile,
        noAuth: Boolean(config.noAuth), allowedOrigins: canonicalizeOrigins(config.allowedOrigins),
        ...(startIdentity ? { startIdentity, ownerPid: pid } : {}),
        ...(supervisor ? { supervisor } : {}),
    };
}

export { getHttpStatePaths, publishHttpState };
