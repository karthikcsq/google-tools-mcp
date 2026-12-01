import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { getConfigDir } from './config.js';
import { canonicalizeOrigins, generateToken } from './httpAuth.js';

const TOKEN_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const MAX_STATE_BYTES = 16 * 1024;
const LOCK_RECORD_VERSION = 2;
const MAX_LOCK_TICKETS = 10_000;

export function getHttpStatePaths(configDir = getConfigDir()) {
    return Object.freeze({
        configDir,
        statePath: path.join(configDir, 'http-server.json'),
        tokenPath: path.join(configDir, 'http-token'),
        startLockPath: path.join(configDir, 'http-service-start.lock'),
        startRecoveryPath: path.join(configDir, 'http-service-start.recovery'),
        startLockRegistryPath: path.join(configDir, 'http-service-start.lock.v2'),
    });
}

async function ensurePrivateDirectory(configDir) {
    await fsp.mkdir(configDir, { recursive: true, mode: DIRECTORY_MODE });
    await fsp.chmod(configDir, DIRECTORY_MODE).catch((error) => {
        if (process.platform !== 'win32') throw error;
    });
}

async function assertRegularPrivateFile(filePath) {
    const stat = await fsp.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`Refusing unsafe HTTP operations file: ${filePath}`);
    }
    await fsp.chmod(filePath, TOKEN_MODE).catch((error) => {
        if (process.platform !== 'win32') throw error;
    });
    return stat;
}

async function atomicWrite(filePath, content) {
    await ensurePrivateDirectory(path.dirname(filePath));
    const temporary = `${filePath}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
    let handle;
    try {
        handle = await fsp.open(temporary, 'wx', TOKEN_MODE);
        await handle.writeFile(content, 'utf8');
        await handle.sync();
        await handle.close();
        handle = null;
        await fsp.rename(temporary, filePath);
        await assertRegularPrivateFile(filePath);
    } finally {
        await handle?.close().catch(() => {});
        await fsp.rm(temporary, { force: true }).catch(() => {});
    }
}

function validateToken(value) {
    const token = String(value || '').trim();
    if (!/^[A-Za-z0-9._~-]{24,512}$/.test(token)) {
        throw new Error('The persisted HTTP bearer token is invalid; rotate it before starting the service.');
    }
    return token;
}

export async function ensureHttpToken({ configDir = getConfigDir(), env = process.env, generate = generateToken, create = true } = {}) {
    const explicit = String(env.GOOGLE_MCP_HTTP_TOKEN || '').trim();
    if (explicit) return Object.freeze({ token: explicit, source: 'environment', persisted: false, path: null });

    const { tokenPath } = getHttpStatePaths(configDir);
    await ensurePrivateDirectory(configDir);
    try {
        await assertRegularPrivateFile(tokenPath);
        return Object.freeze({ token: validateToken(await fsp.readFile(tokenPath, 'utf8')), source: 'file', persisted: true, path: tokenPath });
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }

    if (!create) return Object.freeze({ token: null, source: 'missing', persisted: false, path: tokenPath });

    const token = validateToken(generate());
    let handle;
    try {
        handle = await fsp.open(tokenPath, 'wx', TOKEN_MODE);
        await handle.writeFile(`${token}\n`, 'utf8');
        await handle.sync();
        await handle.close();
        handle = null;
        await assertRegularPrivateFile(tokenPath);
        return Object.freeze({ token, source: 'file', persisted: true, path: tokenPath, created: true });
    } catch (error) {
        await handle?.close().catch(() => {});
        if (error?.code !== 'EEXIST') throw error;
        await assertRegularPrivateFile(tokenPath);
        return Object.freeze({ token: validateToken(await fsp.readFile(tokenPath, 'utf8')), source: 'file', persisted: true, path: tokenPath });
    }
}

function normalizeState(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('HTTP service state is not an object.');
    const pid = Number(value.pid);
    const port = Number(value.port);
    const host = String(value.host || '').trim();
    const endpoint = String(value.endpoint || '').trim();
    const profile = String(value.profile || '').trim();
    const startedAt = String(value.startedAt || '');
    const version = String(value.version || '');
    // Whether the running instance requires a bearer token. Not a secret --
    // just the effective auth mode -- but it has to be part of the published
    // state so a later start/restart can detect that the live process's auth
    // mode no longer matches what was requested. See finding 12: without this,
    // flipping GOOGLE_MCP_HTTP_NO_AUTH off could attach to a still-unauthenticated
    // running server and report success.
    const noAuth = Boolean(value.noAuth);
    const startIdentity = value.startIdentity === undefined ? undefined : String(value.startIdentity || '').trim();
    const ownerPid = value.ownerPid === undefined ? undefined : Number(value.ownerPid);
    const supervisor = value.supervisor === undefined ? undefined : String(value.supervisor || '').trim();
    // The live handler's browser-Origin allowlist, canonicalized. Not a
    // secret -- just the effective non-auth security policy -- but it has to
    // be part of the published state for the same reason noAuth is: a later
    // start/config check has no other way to detect that a still-healthy,
    // still-authenticating running process is enforcing a stale origin
    // policy the operator believes they already changed (finding 18). A
    // no-auth or bearer-token-authenticated server answers an authenticated
    // probe successfully either way, so only the persisted value (not the
    // probe's outcome) can catch this drift.
    const allowedOrigins = canonicalizeOrigins(value.allowedOrigins);
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('HTTP service state has an invalid pid.');
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('HTTP service state has an invalid port.');
    if (!host || !endpoint.startsWith('/') || !profile || !version || !Number.isFinite(Date.parse(startedAt))) {
        throw new Error('HTTP service state is incomplete.');
    }
    if (startIdentity !== undefined && !/^[A-Za-z0-9_-]{16,128}$/.test(startIdentity)) {
        throw new Error('HTTP service state has an invalid start identity.');
    }
    if (ownerPid !== undefined && (!Number.isSafeInteger(ownerPid) || ownerPid <= 0)) {
        throw new Error('HTTP service state has an invalid owner pid.');
    }
    if (supervisor !== undefined && !/^[A-Za-z0-9._-]{1,160}$/.test(supervisor)) {
        throw new Error('HTTP service state has an invalid supervisor identity.');
    }
    const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const url = new URL(`http://${urlHost}:${port}${endpoint}`).toString();
    return Object.freeze({ pid, port, host, endpoint, url, startedAt, version, profile, noAuth, allowedOrigins,
        ...(startIdentity ? { startIdentity, ownerPid: ownerPid || pid } : {}),
        ...(supervisor ? { supervisor } : {}),
    });
}

export async function readHttpState({ configDir = getConfigDir() } = {}) {
    const { statePath } = getHttpStatePaths(configDir);
    try {
        await assertRegularPrivateFile(statePath);
        const stat = await fsp.stat(statePath);
        if (stat.size > MAX_STATE_BYTES) throw new Error('HTTP service state exceeds its size limit.');
        return normalizeState(JSON.parse(await fsp.readFile(statePath, 'utf8')));
    } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
    }
}

export async function publishHttpState(state, { configDir = getConfigDir() } = {}) {
    const normalized = normalizeState(state);
    const { statePath } = getHttpStatePaths(configDir);
    const serializable = {
        pid: normalized.pid, port: normalized.port, host: normalized.host,
        endpoint: normalized.endpoint, startedAt: normalized.startedAt,
        version: normalized.version, profile: normalized.profile,
        noAuth: normalized.noAuth, allowedOrigins: normalized.allowedOrigins,
        ...(normalized.startIdentity ? { startIdentity: normalized.startIdentity, ownerPid: normalized.ownerPid } : {}),
        ...(normalized.supervisor ? { supervisor: normalized.supervisor } : {}),
    };
    await atomicWrite(statePath, `${JSON.stringify(serializable, null, 2)}\n`);
    return normalized;
}

export async function removeHttpState({ configDir = getConfigDir(), expectedPid } = {}) {
    const { statePath } = getHttpStatePaths(configDir);
    if (expectedPid !== undefined) {
        const current = await readHttpState({ configDir }).catch(() => null);
        if (current && current.pid !== expectedPid) return false;
    }
    try { await fsp.unlink(statePath); return true; }
    catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
}

export function removeHttpStateSync({ configDir = getConfigDir(), expectedPid } = {}) {
    const { statePath } = getHttpStatePaths(configDir);
    try {
        if (expectedPid !== undefined) {
            const current = normalizeState(JSON.parse(fs.readFileSync(statePath, 'utf8')));
            if (current.pid !== expectedPid) return false;
        }
        fs.unlinkSync(statePath);
        return true;
    } catch (error) {
        if (error?.code === 'ENOENT') return false;
        return false;
    }
}

export function isProcessAlive(pid, { kill = process.kill } = {}) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { kill(pid, 0); return true; }
    catch (error) { return error?.code === 'EPERM'; }
}

function newStartIdentity() {
    return randomBytes(18).toString('base64url');
}

function normalizeStartLock(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('HTTP service start lock is not an object.');
    const ownerPid = Number(value.ownerPid);
    const startIdentity = String(value.startIdentity || '').trim();
    const acquiredAt = String(value.acquiredAt || '');
    const ownerProcessIdentity = value.ownerProcessIdentity === undefined ? undefined : String(value.ownerProcessIdentity || '').trim();
    if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0 || !/^[A-Za-z0-9_-]{16,128}$/.test(startIdentity) || !Number.isFinite(Date.parse(acquiredAt))) {
        throw new Error('HTTP service start lock is invalid.');
    }
    if (ownerProcessIdentity !== undefined && !/^[A-Za-z0-9._:-]{3,256}$/.test(ownerProcessIdentity)) {
        throw new Error('HTTP service start lock has an invalid process identity.');
    }
    return Object.freeze({ ownerPid, startIdentity, acquiredAt, ...(ownerProcessIdentity ? { ownerProcessIdentity } : {}) });
}

async function readLegacyStartLockAt(filePath) {
    try {
        // The lock itself is a directory. mkdir is atomic, so a competing
        // starter can never observe a zero-byte JSON *file* that looks valid.
        // The small owner file is written only after ownership is established.
        const directory = await fsp.lstat(filePath);
        if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error(`Refusing unsafe HTTP service start lock: ${filePath}`);
        const ownerPath = path.join(filePath, 'owner.json');
        const stat = await fsp.lstat(ownerPath);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Refusing unsafe HTTP service start owner record: ${ownerPath}`);
        if (stat.size > MAX_STATE_BYTES) throw new Error('HTTP service start lock exceeds its size limit.');
        let raw;
        try { raw = await fsp.readFile(ownerPath, 'utf8'); }
        catch (error) {
            // Windows can transiently deny a reader while the owner still has
            // its tiny exclusive record open. Treat it exactly like a partial
            // write; a second starter must wait, never fail or reclaim it.
            if (['EACCES', 'EBUSY', 'EPERM', 'ENOENT'].includes(error?.code)) {
                return Object.freeze({ inProgress: true, mtimeMs: stat.mtimeMs, size: stat.size });
            }
            throw error;
        }
        try { return normalizeStartLock(JSON.parse(raw)); }
        catch (error) {
            // `open(..., 'wx')` deliberately creates before the tiny JSON
            // write completes. Treat a partial file as an in-progress owner,
            // never as a malformed lock to crash a second starter.
            if (error instanceof SyntaxError) return Object.freeze({ inProgress: true, mtimeMs: stat.mtimeMs, size: stat.size });
            throw error;
        }
    } catch (error) {
        // A process can crash after atomic mkdir but before owner.json exists.
        // That is a recoverable in-progress lock, never a parser exception.
        if (error?.code === 'ENOENT') {
            try {
                const directory = await fsp.lstat(filePath);
                if (directory.isDirectory() && !directory.isSymbolicLink()) return Object.freeze({ inProgress: true, mtimeMs: directory.mtimeMs, size: 0 });
            } catch (followUp) { if (followUp?.code !== 'ENOENT') throw followUp; }
            return null;
        }
        throw error;
    }
}

/** Linux exposes a monotonic process start tick in /proc. Other platforms
 * return null and deliberately retain a live PID lock rather than guessing
 * across PID reuse. Injectable callers can supply equivalent platform probes. */
function runProcessIdentityCommand(command, args, execFileImpl = execFile) {
    return new Promise((resolve) => {
        execFileImpl(command, args, { windowsHide: true, timeout: 2_000, maxBuffer: 1_024 }, (error, stdout) => {
            resolve(error ? null : String(stdout || '').trim());
        });
    });
}

export async function getProcessStartIdentity(pid, { platform = process.platform, readFile = fsp.readFile, execFileImpl = execFile } = {}) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    try {
        if (platform === 'win32') {
            // PID is validated numeric before it becomes part of this fixed
            // CIM filter. execFile bypasses a shell entirely. CIM coerces a
            // bare CreationDate to a localized display string, so serialize a
            // UTC tick count explicitly instead of parsing that display.
            const creation = await runProcessIdentityCommand('powershell.exe', [
                '-NoProfile', '-NonInteractive', '-Command', `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if ($null -ne $p) { $p.CreationDate.ToUniversalTime().Ticks }`,
            ], execFileImpl);
            return /^\d{15,20}$/.test(creation || '') ? `win32:${creation}` : null;
        }
        if (platform === 'darwin') {
            const started = await runProcessIdentityCommand('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], execFileImpl);
            return started ? `darwin:${started.replace(/\s+/g, '_')}` : null;
        }
        if (platform !== 'linux') return null;
        const raw = await readFile(`/proc/${pid}/stat`, 'utf8');
        const afterCommand = raw.slice(raw.lastIndexOf(')') + 1).trim().split(/\s+/);
        const startTicks = afterCommand[19]; // field 22, after state is field 3.
        return /^\d+$/.test(startTicks) ? `linux:${startTicks}` : null;
    } catch { return null; }
}

export async function readHttpServiceStartLock({ configDir = getConfigDir() } = {}) {
    const paths = getHttpStatePaths(configDir);
    const legacy = await readLegacyStartLockAt(paths.startLockPath);
    if (legacy) return legacy;
    const records = await readTicketRecords(paths.startLockRegistryPath);
    const active = records.find((record) => !record.released);
    return active ? active.lock : null;
}

async function publishExclusiveRecord(filePath, value) {
    await ensurePrivateDirectory(path.dirname(filePath));
    const temporary = `${filePath}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
    let handle;
    try {
        handle = await fsp.open(temporary, 'wx', TOKEN_MODE);
        await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8');
        await handle.sync();
        await handle.close();
        handle = null;
        await fsp.link(temporary, filePath);
        await assertRegularPrivateFile(filePath);
    } finally {
        await handle?.close().catch(() => {});
        await fsp.rm(temporary, { force: true }).catch(() => {});
    }
}

function ticketName(ticket) {
    return `${String(ticket).padStart(8, '0')}.json`;
}

async function lockIsStale(lock, { isAlive, getProcessIdentity }) {
    if (!lock || lock.inProgress) return false;
    if (!isAlive(lock.ownerPid)) return true;
    if (!lock.ownerProcessIdentity) return false;
    const observed = await getProcessIdentity(lock.ownerPid);
    return Boolean(observed && observed !== lock.ownerProcessIdentity);
}

async function readTicketRecords(registryPath) {
    let names;
    try {
        const stat = await fsp.lstat(registryPath);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Refusing unsafe HTTP service lock registry: ${registryPath}`);
        names = await fsp.readdir(registryPath);
    } catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
    const tickets = names.filter((name) => /^\d{8}\.json$/.test(name)).sort();
    if (tickets.length > MAX_LOCK_TICKETS) throw new Error('HTTP service lock registry exceeds its bounded ticket limit.');
    const released = new Set(names.filter((name) => /^\d{8}\.released$/.test(name)).map((name) => name.slice(0, 8)));
    const records = [];
    for (const name of tickets) {
        const filePath = path.join(registryPath, name);
        const stat = await assertRegularPrivateFile(filePath);
        if (stat.size > MAX_STATE_BYTES) throw new Error('HTTP service start lock exceeds its size limit.');
        const value = JSON.parse(await fsp.readFile(filePath, 'utf8'));
        if (value.version !== LOCK_RECORD_VERSION || value.ticket !== Number(name.slice(0, 8))) throw new Error('HTTP service ticket record is invalid.');
        records.push({ ticket: value.ticket, lock: normalizeStartLock(value), released: released.has(name.slice(0, 8)), filePath });
    }
    return records;
}

async function markTicketReleased(registryPath, ticket, startIdentity) {
    const marker = path.join(registryPath, `${String(ticket).padStart(8, '0')}.released`);
    try {
        await publishExclusiveRecord(marker, { version: LOCK_RECORD_VERSION, ticket, startIdentity, releasedAt: new Date().toISOString() });
        return true;
    } catch (error) {
        if (error?.code === 'EEXIST') return false;
        throw error;
    }
}

function sleepFor(ms, sleep) {
    return sleep ? sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Acquire the per-profile start/attach lock. A live owner is never displaced:
 * callers wait only until their own bounded deadline. Immutable, monotonically
 * numbered ticket records are atomically hard-linked into a persistent
 * registry. Release and crash recovery add a unique tombstone; neither ever
 * deletes a pathname that a replacement owner could reuse.
 */
export async function acquireHttpServiceStartLock({
    configDir = getConfigDir(), timeoutMs = 45_000, pollMs = 100,
    isAlive = isProcessAlive, sleep, now = () => Date.now(), ownerPid = process.pid,
    startIdentity = newStartIdentity(), onWait, getProcessIdentity = getProcessStartIdentity,
} = {}) {
    const { startLockPath, startRecoveryPath, startLockRegistryPath } = getHttpStatePaths(configDir);
    const deadline = now() + timeoutMs;
    const ownerProcessIdentity = await getProcessIdentity(ownerPid);
    const lock = Object.freeze({ ownerPid, startIdentity, acquiredAt: new Date(now()).toISOString(),
        ...(ownerProcessIdentity ? { ownerProcessIdentity } : {}),
    });
    // Old fixed-name artifacts may belong to a still-running older release.
    // They are never removed by v2 because that protocol cannot identify a
    // pathname replacement atomically. This is a conservative bounded failure.
    const legacy = await readLegacyStartLockAt(startLockPath);
    const oldRecovery = await readLegacyStartLockAt(startRecoveryPath);
    if (legacy || oldRecovery) {
        const error = new Error('Timed out waiting for a legacy HTTP service start lock. The existing artifact was left untouched.');
        error.code = 'HTTP_SERVICE_START_LOCK_TIMEOUT';
        throw error;
    }
    await ensurePrivateDirectory(startLockRegistryPath);
    let ticket;
    while (ticket === undefined) {
        if (now() >= deadline) break;
        const records = await readTicketRecords(startLockRegistryPath);
        const candidate = (records.at(-1)?.ticket || 0) + 1;
        if (candidate > MAX_LOCK_TICKETS) throw new Error('HTTP service lock registry exhausted its bounded ticket space.');
        try {
            await publishExclusiveRecord(path.join(startLockRegistryPath, ticketName(candidate)), { version: LOCK_RECORD_VERSION, ticket: candidate, ...lock });
            ticket = candidate;
        } catch (error) {
            if (error?.code !== 'EEXIST') throw error;
        }
    }
    for (;;) {
        const records = await readTicketRecords(startLockRegistryPath);
        const prior = records.filter((record) => record.ticket < ticket && !record.released);
        for (const record of prior) {
            if (await lockIsStale(record.lock, { isAlive, getProcessIdentity })) {
                await markTicketReleased(startLockRegistryPath, record.ticket, record.lock.startIdentity);
            }
        }
        const current = (await readTicketRecords(startLockRegistryPath)).find((record) => !record.released);
        if (current?.ticket === ticket) {
            let released = false;
            return Object.freeze({ ...lock, async release() {
                if (released) return false;
                released = true;
                return markTicketReleased(startLockRegistryPath, ticket, startIdentity);
            } });
        }
        if (now() >= deadline) break;
        onWait?.({ reason: 'owned-by-live-process', ownerPid: current?.lock.ownerPid });
        // eslint-disable-next-line no-await-in-loop -- bounded lock polling.
        await sleepFor(pollMs, sleep);
    }
    if (ticket !== undefined) await markTicketReleased(startLockRegistryPath, ticket, startIdentity).catch(() => {});
    const error = new Error('Timed out waiting for the per-profile HTTP service start lock. The existing owner was left untouched.');
    error.code = 'HTTP_SERVICE_START_LOCK_TIMEOUT';
    throw error;
}
