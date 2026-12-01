// Noninteractive setup orchestration. This is deliberately separate from the
// interactive wizard so command options can resolve profile/configDir before
// importing modules that snapshot startup environment.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildClientEntry, createClientAdapters, entriesEqual, reconcileClientEntry } from './clientAdapters.js';
import { acquireHttpServiceStartLock, ensureHttpToken, getHttpStatePaths } from './httpState.js';
import { getHttpServiceStatus, resolveHttpServiceConfig, stopHttpService, waitForHttpService } from './httpLifecycle.js';
import { getSupervisorPaths, installSupervisor, inspectSupervisor, quiesceSupervisor, removeSupervisor, restoreSupervisorDefinition, snapshotSupervisorDefinition } from './service/supervisor.js';
import { getSetupManifestPath, persistEffectiveTransport, restoreEffectiveTransport, writeSetupManifest, writeSetupTransactionBackup } from './service/setupManifest.js';
import { runArgv } from './shellSafe.js';

export const DEFAULT_SETUP_TRANSPORT = 'stdio';
const PUBLIC_ERROR_BRAND = Symbol.for('google-tools-mcp.command-public-error');

function safeResultEntry(entry) {
    if (!entry || typeof entry !== 'object') return entry;
    const copy = structuredClone(entry);
    if (copy.headers) copy.headers = Object.fromEntries(Object.keys(copy.headers).map((key) => [key, '[REDACTED]']));
    if (copy.env) copy.env = Object.fromEntries(Object.keys(copy.env).map((key) => [key, '[REDACTED]']));
    return copy;
}

function error(code, message) {
    const result = new Error(message);
    result.code = code;
    result[PUBLIC_ERROR_BRAND] = true;
    return result;
}

function credentialsFromJson(value) {
    const source = value?.installed || value?.web;
    if (!source?.client_id || !source?.client_secret) throw error('INVALID_CREDENTIALS_FILE', 'Credential file must contain an installed or web OAuth client with client_id and client_secret.');
    return source;
}

async function copyCredentials(credentialsPath, configDir, { readFile = fs.readFile, mkdir = fs.mkdir, chmod = fs.chmod, writeFile = fs.writeFile, rename = fs.rename, unlink = fs.unlink } = {}) {
    const sourcePath = path.resolve(credentialsPath);
    let content;
    try { content = await readFile(sourcePath, 'utf8'); }
    catch { throw error('CREDENTIALS_FILE_UNREADABLE', 'Credentials file could not be read.'); }
    try { credentialsFromJson(JSON.parse(content)); }
    catch (cause) { if (cause?.code) throw cause; throw error('INVALID_CREDENTIALS_FILE', 'Credentials file is not valid OAuth client JSON.'); }
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    await chmod(configDir, 0o700).catch((cause) => { if (process.platform !== 'win32') throw cause; });
    const destination = path.join(configDir, 'credentials.json');
    let previous = null;
    try { previous = await readFile(destination, 'utf8'); } catch (cause) { if (cause?.code !== 'ENOENT') throw cause; }
    const temporary = `${destination}.tmp-${process.pid}-${Date.now()}`;
    try {
        await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await chmod(temporary, 0o600).catch((cause) => { if (process.platform !== 'win32') throw cause; });
        await rename(temporary, destination);
        await chmod(destination, 0o600).catch((cause) => { if (process.platform !== 'win32') throw cause; });
    } finally { await unlink(temporary).catch(() => {}); }
    return { destination, previous };
}

async function restoreCredentials(record, { readFile = fs.readFile, writeFile = fs.writeFile, unlink = fs.unlink, chmod = fs.chmod } = {}) {
    if (!record?.destination) return false;
    if (record.previous === null) {
        await unlink(record.destination).catch((cause) => { if (cause?.code !== 'ENOENT') throw cause; });
        try { await readFile(record.destination, 'utf8'); }
        catch (cause) { if (cause?.code === 'ENOENT') return true; throw cause; }
        throw new Error('Credential rollback verification found an unexpected file.');
    }
    await writeFile(record.destination, record.previous, { encoding: 'utf8', mode: 0o600 });
    await chmod(record.destination, 0o600).catch((cause) => { if (process.platform !== 'win32') throw cause; });
    if (await readFile(record.destination, 'utf8') !== record.previous) throw new Error('Credential rollback verification failed.');
    return true;
}

async function findCredentialState({ configDir, env, readFile = fs.readFile }) {
    if (String(env.SERVICE_ACCOUNT_PATH || '').trim()) return { configured: true, source: 'service-account' };
    if (String(env.GOOGLE_CLIENT_ID || '').trim() && String(env.GOOGLE_CLIENT_SECRET || '').trim()) return { configured: true, source: 'environment' };
    try {
        credentialsFromJson(JSON.parse(await readFile(path.join(configDir, 'credentials.json'), 'utf8')));
        return { configured: true, source: 'protected-file' };
    } catch { return { configured: false, source: 'missing' }; }
}

function defaultLaunch() {
    return Object.freeze({ command: process.execPath, args: [path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js')], source: 'running-copy' });
}

function normalizeClientName(name) {
    const normalized = String(name || '').toLowerCase().replace(/[^a-z]/g, '');
    if (normalized === 'codex') return 'codex';
    if (normalized === 'claude' || normalized === 'claudecode') return 'claude';
    return null;
}

function selectedAdapters(adapters, selectedClients) {
    if (!selectedClients?.length) return adapters;
    const wanted = new Set(selectedClients.map(normalizeClientName));
    return adapters.filter((adapter) => wanted.has(normalizeClientName(adapter.name)));
}

async function preflightAdapters(adapters) {
    const available = [];
    for (const adapter of adapters) {
        // eslint-disable-next-line no-await-in-loop -- adapters invoke local CLI probes serially for predictable diagnostics.
        if (await adapter.detect()) available.push(adapter);
    }
    return available;
}

async function restoreAdapterEntries(snapshots) {
    const results = [];
    for (const snapshot of snapshots) {
        try {
            // eslint-disable-next-line no-await-in-loop -- restore each exact captured entry.
            await snapshot.adapter.remove();
            // eslint-disable-next-line no-await-in-loop -- restore each exact captured entry.
            if (snapshot.entry) await snapshot.adapter.add(snapshot.entry);
            const verified = await snapshot.adapter.get();
            results.push({ client: snapshot.adapter.name, restored: snapshot.entry
                ? verified.status === 'found' && entriesEqual(verified.entry, snapshot.entry)
                : verified.status === 'missing' });
        } catch { results.push({ client: snapshot.adapter.name, restored: false }); }
    }
    return results;
}

async function snapshotPrivateFile(filePath, { readFile = fs.readFile, lstat = fs.lstat } = {}) {
    try {
        const stat = await lstat(filePath);
        if (!stat.isFile() || stat.isSymbolicLink()) throw error('UNSAFE_PRIVATE_FILE', 'A managed private file has an unsafe type.');
        return Object.freeze({ filePath, present: true, content: await readFile(filePath, 'utf8') });
    } catch (cause) {
        if (cause?.code === 'ENOENT') return Object.freeze({ filePath, present: false, content: null });
        throw cause;
    }
}

async function restorePrivateFile(snapshot, { mkdir = fs.mkdir, chmod = fs.chmod, writeFile = fs.writeFile, rename = fs.rename, unlink = fs.unlink, readFile = fs.readFile } = {}) {
    if (!snapshot) return false;
    if (!snapshot.present) {
        await unlink(snapshot.filePath).catch((cause) => { if (cause?.code !== 'ENOENT') throw cause; });
        try { await readFile(snapshot.filePath, 'utf8'); }
        catch (cause) { if (cause?.code === 'ENOENT') return true; throw cause; }
        throw new Error('Private-file rollback verification found an unexpected file.');
    }
    await mkdir(path.dirname(snapshot.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${snapshot.filePath}.rollback-${process.pid}-${Date.now()}`;
    try {
        await writeFile(temporary, snapshot.content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await chmod(temporary, 0o600).catch((cause) => { if (process.platform !== 'win32') throw cause; });
        await rename(temporary, snapshot.filePath);
        await chmod(snapshot.filePath, 0o600).catch((cause) => { if (process.platform !== 'win32') throw cause; });
        if (await readFile(snapshot.filePath, 'utf8') !== snapshot.content) throw new Error('Private-file rollback verification failed.');
    } finally { await unlink(temporary).catch(() => {}); }
    return true;
}

/**
 * Reusable setup core. It never prompts: caller selection is explicit and all
 * mutable operations are injectable for tests. Client config is changed only
 * after the HTTP service has passed authenticated discovery and supervisor
 * inspection.
 */
export async function runSetupCore({
    configDir, profile = 'default', env = process.env, transport = DEFAULT_SETUP_TRANSPORT,
    selectedClients = [], credentialsFile, credentialsEnv, dryRun = false, repair = false,
    launch = defaultLaunch(), adapters, deps = {},
} = {}) {
    if (!path.isAbsolute(String(configDir || ''))) throw error('INVALID_CONFIG_DIR', 'Setup requires an absolute config directory.');
    if (!['stdio', 'http'].includes(transport)) throw error('INVALID_TRANSPORT', 'Transport must be stdio or http.');
    const scopedEnv = { ...env, GOOGLE_MCP_PROFILE: profile, GOOGLE_MCP_CONFIG_DIR: path.resolve(configDir) };
    const run = deps.run || ((argv) => runArgv(argv, { env: { ...process.env, ...scopedEnv } }));
    if (credentialsEnv) {
        const source = String(scopedEnv[credentialsEnv] || '').trim();
        if (!source) throw error('CREDENTIALS_ENV_MISSING', `Credentials environment variable ${credentialsEnv} is not set.`);
        credentialsFile = source;
    }
    const credentialPlan = credentialsFile ? { source: 'provided-file', destination: path.join(configDir, 'credentials.json') } : null;
    const existingCredentials = await findCredentialState({ configDir, env: scopedEnv, readFile: deps.readFile || fs.readFile });
    if (!credentialPlan && !existingCredentials.configured) throw error('CREDENTIALS_REQUIRED', 'OAuth credentials are required. Provide --credentials-file or --credentials-env, or configure protected credentials first.');
    const normalizedRequestedClients = [...new Set(selectedClients.map(normalizeClientName))];
    if (normalizedRequestedClients.some((name) => !name)) throw error('UNKNOWN_CLIENT', 'One or more selected clients are not supported. Use codex or claude.');
    let clientAdapters = selectedAdapters(adapters || deps.adapters || createClientAdapters({ run, env: scopedEnv, homedir: deps.homedir }), normalizedRequestedClients);
    if (normalizedRequestedClients.length && clientAdapters.length !== normalizedRequestedClients.length) {
        throw error('UNKNOWN_CLIENT', 'One or more selected clients are not supported. Use codex or claude.');
    }
    const availableAdapters = await preflightAdapters(clientAdapters);
    if (normalizedRequestedClients.length && availableAdapters.length !== clientAdapters.length) {
        throw error('CLIENT_NOT_INSTALLED', 'One or more selected MCP clients could not be inspected. Client configuration was not changed.');
    }
    // The wizard and a client-unspecified command use only installed clients.
    // Explicit selections fail above rather than silently changing a subset.
    clientAdapters = normalizedRequestedClients.length ? clientAdapters : availableAdapters;
    if (!clientAdapters.length) throw error('NO_CLIENTS_SELECTED', 'Select at least one supported client.');
    const plan = { profile, configDir: path.resolve(configDir), transport, credentials: credentialPlan || existingCredentials,
        clients: clientAdapters.map((adapter) => adapter.name), selectedClients: normalizedRequestedClients.length ? normalizedRequestedClients : clientAdapters.map((adapter) => normalizeClientName(adapter.name)), supervisor: transport === 'http', launch: { source: launch.source || 'explicit' } };
    const httpConfig = transport === 'http' ? resolveHttpServiceConfig(scopedEnv) : null;
    const snapshots = [];
    for (const adapter of clientAdapters) {
        // eslint-disable-next-line no-await-in-loop -- all conflicts are found before credentials/service writes.
        const current = await adapter.get();
        if (current.status === 'unknown') throw error('CLIENT_INSPECTION_FAILED', `${adapter.name} configuration could not be inspected. Client configuration was not changed.`);
        const owned = current.status !== 'found' || (transport === 'http'
            ? current.entry?.url === httpConfig.url
            : entriesEqual(current.entry, buildClientEntry(adapter.name, { transport: 'stdio', launch })));
        if (!owned && !repair) throw error('CLIENT_CONFLICT', `${adapter.name} has a customized MCP entry. Re-run with --repair to replace only the owned google entry.`);
        snapshots.push({ adapter, entry: current.status === 'found' ? current.entry : null });
    }
    if (dryRun) return Object.freeze({ ok: true, dryRun: true, plan });

    const fileOps = deps.fileOps || {};
    const protectedSnapshots = [];
    const capture = async (filePath) => {
        const snapshot = await snapshotPrivateFile(filePath, fileOps);
        protectedSnapshots.push(snapshot);
        return snapshot;
    };
    // Save all mutable private records before any credential, supervisor, or
    // manifest write.  These snapshots are intentionally never returned or
    // logged because they can contain OAuth client material.
    await capture(path.join(configDir, 'credentials.json'));
    await capture(path.join(configDir, '.env'));
    await capture(getSetupManifestPath(configDir));
    const statePaths = getHttpStatePaths(configDir);
    if (transport === 'http') {
        await capture(statePaths.tokenPath);
        const paths = getSupervisorPaths({ configDir, profile, env: scopedEnv, homedir: deps.homedir });
        await Promise.all([paths.runtimePath, paths.manifestPath,
            process.platform === 'win32' ? paths.taskXmlPath : process.platform === 'darwin' ? paths.plistPath : paths.unitPath]
            .map(capture));
    }
    let credentialRecord;
    const outcomes = [];
    let transportRecord;
    let lifecycleLock;
    let supervisor;
    let supervisorWasInstalled = false;
    let supervisorInstallAttempted = false;
    let priorSupervisorDefinition;
    let serviceOwnershipVerified = false;
    try {
    if (credentialsFile) credentialRecord = await copyCredentials(credentialsFile, configDir, deps.fileOps);
    const credentials = await findCredentialState({ configDir, env: scopedEnv, readFile: deps.readFile || fs.readFile });
    if (!credentials.configured) throw error('CREDENTIALS_REQUIRED', 'Protected credentials were not available after provisioning.');

    let connection = { transport: 'stdio' };
    let service;
    if (transport === 'http') {
        const httpConfig = resolveHttpServiceConfig(scopedEnv);
        lifecycleLock = await (deps.acquireHttpServiceStartLock || acquireHttpServiceStartLock)({ configDir });
        const tokenInfo = httpConfig.noAuth ? { token: null, source: 'disabled', path: null } : await ensureHttpToken({ configDir, env: scopedEnv });
        // The platform supervisor owns process launch. setup never starts a
        // detached fallback and then merely installs a login item beside it.
        const existingSupervisor = await (deps.inspectSupervisor || inspectSupervisor)({ configDir, profile, env: scopedEnv, run, homedir: deps.homedir });
        supervisorWasInstalled = existingSupervisor.status === 'installed';
        if (supervisorWasInstalled) {
            priorSupervisorDefinition = await (deps.snapshotSupervisorDefinition || snapshotSupervisorDefinition)({
                configDir, profile, env: scopedEnv, run, readFile: deps.readFile || fs.readFile, homedir: deps.homedir,
            });
        }
        // A Windows /Create can succeed before /Run fails. Record intent
        // before awaiting so rollback removes or restores that partial task.
        supervisorInstallAttempted = true;
        supervisor = await (deps.installSupervisor || installSupervisor)({ configDir, profile, launch, env: scopedEnv, run, fileOps: deps.fileOps, homedir: deps.homedir });
        const supervisorStatus = await (deps.inspectSupervisor || inspectSupervisor)({ configDir, profile, env: scopedEnv, run, homedir: deps.homedir });
        if (supervisorStatus.status !== 'installed') throw error('SUPERVISOR_NOT_INSTALLED', 'The per-user service supervisor could not be verified. Client configuration was not changed.');
        service = await (deps.waitForHttpService || waitForHttpService)({ configDir, env: scopedEnv, onProgress: deps.onProgress });
        const verified = await (deps.getHttpServiceStatus || getHttpServiceStatus)({ configDir, env: scopedEnv });
        if (!verified.healthy) throw error('SERVICE_DISCOVERY_FAILED', 'The service was not healthy after supervisor installation. Client configuration was not changed.');
        if (verified.state?.supervisor !== supervisor.name) throw error('SUPERVISOR_OWNERSHIP_UNVERIFIED', 'A healthy HTTP process was found, but it did not prove ownership by the installed per-user supervisor. Client configuration was not changed.');
        serviceOwnershipVerified = true;
        connection = { transport: 'http', url: httpConfig.url, token: tokenInfo.token, noAuth: httpConfig.noAuth, tokenPath: tokenInfo.path };
    }

    await (deps.writeSetupTransactionBackup || writeSetupTransactionBackup)({ configDir, profile, transport,
        entries: snapshots.map(({ adapter, entry }) => ({ client: adapter.name, entry })) });
    for (const snapshot of snapshots) {
        const adapter = snapshot.adapter;
        const desired = buildClientEntry(adapter.name, { ...connection, launch });
        // eslint-disable-next-line no-await-in-loop -- each client update is an independent reversible transaction.
        // eslint-disable-next-line no-await-in-loop -- preserve rollback semantics per adapter.
        const result = await reconcileClientEntry(adapter, desired, {
            confirm: async () => true,
            backup: async () => {},
            tokenPath: connection.tokenPath,
            noAuth: Boolean(connection.noAuth),
        });
        if (!result.ok) throw error('CLIENT_RECONCILE_FAILED', `${adapter.name} registration could not be reconciled (${result.status}).`);
        outcomes.push({ client: adapter.name, status: result.status, desired: safeResultEntry(desired) });
    }
    transportRecord = await (deps.persistEffectiveTransport || persistEffectiveTransport)({ configDir, transport });
    const manifest = await (deps.writeSetupManifest || writeSetupManifest)({ configDir, profile, transport,
        selectedClients: plan.selectedClients, supervisor: supervisor?.name || null });
    return Object.freeze({ ok: true, profile, transport, credentials: { source: credentials.source }, service: service ? { status: service.status, url: connection.url } : null,
        supervisor: supervisor ? { status: supervisor.status, name: supervisor.name } : null, clients: outcomes,
        manifest: { selectedClients: manifest.selectedClients, transport: manifest.transport, supervisor: manifest.supervisor } });
    } catch (cause) {
        let transportRollback = 'unchanged';
        if (transportRecord) {
            try {
                const restoredTransport = await (deps.restoreEffectiveTransport || restoreEffectiveTransport)(transportRecord);
                transportRollback = restoredTransport ? 'restored' : 'restore-failed';
            } catch { transportRollback = 'restore-failed'; }
        }
        const restored = await restoreAdapterEntries(snapshots);
        let credentialRollback = 'unchanged';
        if (credentialRecord) {
            try {
                const restoredCredentials = await (deps.restoreCredentials || restoreCredentials)(credentialRecord, deps.fileOps);
                credentialRollback = restoredCredentials ? 'restored' : 'restore-failed';
            } catch { credentialRollback = 'restore-failed'; }
        }
        const rollback = { clients: restored, credentials: credentialRollback, transport: transportRollback, privateFiles: [], supervisor: 'unchanged' };
        if (transport === 'http' && supervisorInstallAttempted) {
            // A successfully authenticated, state-matched process is ours.
            // Quiesce its manager first so an owned scheduled restart cannot
            // race the stop/package/configuration rollback.
            let supervisorQuiesced = !serviceOwnershipVerified;
            if (serviceOwnershipVerified) {
                try {
                    await (deps.quiesceSupervisor || quiesceSupervisor)({ configDir, profile, env: scopedEnv, run, homedir: deps.homedir });
                    supervisorQuiesced = true;
                } catch { rollback.service = 'rollback-quiesce-failed'; }
                if (supervisorQuiesced) {
                    const stopped = await (deps.stopHttpService || stopHttpService)({ configDir, env: scopedEnv, heldLock: lifecycleLock }).catch(() => ({ status: 'rollback-stop-failed' }));
                    rollback.service = stopped.status;
                }
            }
            if (!supervisorWasInstalled && supervisorQuiesced) {
                await (deps.removeSupervisor || removeSupervisor)({ configDir, profile, env: scopedEnv, run, homedir: deps.homedir }).catch(() => {});
                rollback.supervisor = 'removed-new';
            } else if (supervisorWasInstalled && priorSupervisorDefinition && supervisorQuiesced) {
                try {
                    await (deps.restoreSupervisorDefinition || restoreSupervisorDefinition)({
                        configDir, profile, snapshot: priorSupervisorDefinition, env: scopedEnv,
                        run, fileOps: deps.fileOps, homedir: deps.homedir,
                    });
                    rollback.supervisor = 'restored';
                } catch { rollback.supervisor = 'restore-failed'; }
            } else if (!supervisorQuiesced) rollback.supervisor = 'rollback-quiesce-failed';
            else rollback.supervisor = 'restore-metadata-missing';
        }
        for (const snapshot of protectedSnapshots.reverse()) {
            // eslint-disable-next-line no-await-in-loop -- restore each captured private record independently.
            try { await restorePrivateFile(snapshot, fileOps); rollback.privateFiles.push({ file: path.basename(snapshot.filePath), restored: true }); }
            catch { rollback.privateFiles.push({ file: path.basename(snapshot.filePath), restored: false }); }
        }
        const failure = cause?.[PUBLIC_ERROR_BRAND]
            ? error(cause.code, cause.message)
            : error('CLIENT_RECONCILE_FAILED', 'Client configuration reconciliation failed.');
        failure.rollback = rollback;
        throw failure;
    } finally {
        await lifecycleLock?.release();
    }
}
