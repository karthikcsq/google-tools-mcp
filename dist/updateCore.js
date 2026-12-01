// Managed update transaction. It stages a requested package before touching
// the global installation, stops only a verified owned service, and rolls
// back the prior package plus owned client entries when validation fails.
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { buildClientEntry, createClientAdapters, entriesEqual } from './clientAdapters.js';
import { getHttpServiceStatus, stopHttpService, waitForHttpService } from './httpLifecycle.js';
import { acquireHttpServiceStartLock, ensureHttpToken, removeHttpState } from './httpState.js';
import { connectModernHttpClient } from './httpClient.js';
import { compareVersions, fetchLatestVersion, isValidSemver } from './updateCheck.js';
import { readSetupManifest, writeSetupManifest } from './service/setupManifest.js';
import { probeStdioCandidate } from './service/probeCandidate.js';
import { getSupervisorIdentity, installSupervisor, inspectSupervisor, quiesceSupervisor, resumeSupervisor } from './service/supervisor.js';
import { runArgv } from './shellSafe.js';

const packageVersion = createRequire(import.meta.url)('../package.json').version;
const PUBLIC_ERROR_BRAND = Symbol.for('google-tools-mcp.command-public-error');

function updateError(code, message) {
    const result = new Error(message);
    result.code = code;
    result[PUBLIC_ERROR_BRAND] = true;
    return result;
}

function major(version) {
    const found = String(version || '').match(/^(\d+)\./);
    return found ? Number(found[1]) : null;
}

function updateDirectory(configDir) { return path.join(configDir, 'update-backups'); }

async function atomicPrivateJson(filePath, value, { mkdir = fs.mkdir, chmod = fs.chmod, writeFile = fs.writeFile, rename = fs.rename, unlink = fs.unlink } = {}) {
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await chmod(path.dirname(filePath), 0o700).catch((error) => { if (process.platform !== 'win32') throw error; });
    const temp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    try {
        await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await chmod(temp, 0o600).catch((error) => { if (process.platform !== 'win32') throw error; });
        await rename(temp, filePath);
        await chmod(filePath, 0o600).catch((error) => { if (process.platform !== 'win32') throw error; });
    } finally { await unlink(temp).catch(() => {}); }
}

export async function inspectGlobalInstall({ run, readFile = fs.readFile } = {}) {
    const root = String(await run(['npm', 'root', '-g'])).trim();
    if (!root) throw updateError('GLOBAL_INSTALL_NOT_FOUND', 'npm did not report a global package root.');
    const packageDir = path.join(root, 'google-tools-mcp');
    let manifest;
    try { manifest = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8')); }
    catch { throw updateError('GLOBAL_INSTALL_NOT_FOUND', 'No global google-tools-mcp installation was found.'); }
    if (!manifest?.version) throw updateError('GLOBAL_INSTALL_INVALID', 'Global google-tools-mcp package metadata is invalid.');
    return Object.freeze({ root, packageDir, version: String(manifest.version), launch: { command: process.execPath, args: [path.join(packageDir, 'dist', 'index.js')], source: 'global' } });
}

export async function getUpdateStatus({ configDir, env = process.env, run, fetchLatest = fetchLatestVersion, readFile = fs.readFile } = {}) {
    const [installed, manifest, service, latestResult] = await Promise.allSettled([
        inspectGlobalInstall({ run, readFile }),
        readSetupManifest({ configDir, readFile }),
        getHttpServiceStatus({ configDir, env }),
        fetchLatest({ fetchImpl: globalThis.fetch }),
    ]);
    const installedVersion = installed.status === 'fulfilled' ? installed.value.version : null;
    const latestVersion = latestResult.status === 'fulfilled' ? latestResult.value : null;
    const runningVersion = service.status === 'fulfilled' && service.value.healthy ? service.value.identity?.version : null;
    return Object.freeze({ runningVersion, installedVersion, latestVersion: latestVersion || null,
        updateAvailable: Boolean(latestVersion && installedVersion && compareVersions(latestVersion, installedVersion) > 0),
        configuredTransport: manifest.status === 'fulfilled' ? manifest.value?.transport || null : null });
}

function ownedEntry(entry, transport, url) {
    if (!entry || typeof entry !== 'object') return false;
    if (transport === 'http') return entry.url === url;
    return path.isAbsolute(String(entry.command || '')) && Array.isArray(entry.args) && entry.args.some((arg) => /[\\/]google-tools-mcp[\\/]dist[\\/]index\.js$/i.test(String(arg)));
}

async function freeLoopbackPort() {
    const server = createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
}

function boundedChildExit(child, timeoutMs = 5_000) {
    return new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode) return resolve();
        const timer = setTimeout(resolve, timeoutMs);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
}

/** Start the staged archive in a disposable loopback profile. It verifies the
 * authenticated discovery and tools/list protocol surface before global npm
 * state can be changed. The only PID it signals is its directly spawned child. */
export async function verifyStagedMcpCandidate({
    verifyIndex, targetVersion, root, timeoutMs = 20_000, spawnImpl = spawn,
    ensureToken = ensureHttpToken, waitForService = waitForHttpService, connectClient = connectModernHttpClient,
} = {}) {
    const configDir = path.join(root, 'candidate-profile');
    const port = await freeLoopbackPort();
    const env = { ...process.env };
    // Never inherit a user-selected token/no-auth switch into the disposable
    // candidate. It must create and prove its own protected loopback token.
    delete env.GOOGLE_MCP_HTTP_TOKEN;
    delete env.GOOGLE_MCP_HTTP_NO_AUTH;
    Object.assign(env, {
        CI: 'true', NO_UPDATE_NOTIFIER: '1', GOOGLE_MCP_CONFIG_DIR: configDir,
        GOOGLE_MCP_PROFILE: 'candidate', GOOGLE_MCP_TRANSPORT: 'http',
        GOOGLE_MCP_PORT: String(port), GOOGLE_MCP_ENDPOINT: '/mcp', GOOGLE_MCP_HTTP_HOST: '127.0.0.1',
    });
    const tokenInfo = await ensureToken({ configDir, env });
    let child;
    let client;
    try {
        child = spawnImpl(process.execPath, [verifyIndex, 'serve'], {
            cwd: root, env, stdio: 'ignore', windowsHide: true,
        });
        const childFailure = new Promise((_, reject) => child.once('error', reject));
        const childExit = new Promise((_, reject) => child.once('exit', (code, signal) => {
            reject(new Error(`Staged candidate exited before readiness (${code ?? signal ?? 'unknown'}).`));
        }));
        const startedAt = Date.now();
        const service = await Promise.race([
            waitForService({ configDir, env, timeoutMs, expectedVersion: targetVersion }), childFailure, childExit,
        ]);
        if (!service?.healthy || service.identity?.version !== targetVersion) {
            throw new Error('Staged candidate did not pass authenticated discovery.');
        }
        const remaining = Math.max(1_000, timeoutMs - (Date.now() - startedAt));
        client = await connectClient(service.state.url, { token: tokenInfo.token, timeoutMs: remaining });
        const listing = await client.listTools({ timeout: remaining, maxTotalTimeout: remaining });
        if (!Array.isArray(listing?.tools)) throw new Error('Staged candidate did not return a tools/list result.');
        return Object.freeze({ healthy: true, toolCount: listing.tools.length });
    } finally {
        await client?.close().catch(() => {});
        if (child && child.exitCode === null && !child.signalCode) {
            try { child.kill('SIGTERM'); } catch {}
            await boundedChildExit(child);
        }
        await removeHttpState({ configDir }).catch(() => {});
    }
}

async function stagePackage({
    targetVersion, installed, run, mkdtemp = fs.mkdtemp, readdir = fs.readdir, readFile = fs.readFile,
    verifyCandidate = verifyStagedMcpCandidate, verifyStdioCandidate = probeStdioCandidate,
}) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-update-'));
    const stageDir = path.join(root, 'stage');
    const rollbackDir = path.join(root, 'rollback');
    const verifyDir = path.join(root, 'verify');
    await fs.mkdir(stageDir, { recursive: true });
    await fs.mkdir(rollbackDir, { recursive: true });
    await run(['npm', 'pack', `google-tools-mcp@${targetVersion}`, '--pack-destination', stageDir]);
    await run(['npm', 'pack', installed.packageDir, '--pack-destination', rollbackDir]);
    const findTarball = async (directory) => {
        const names = await readdir(directory);
        const packageFile = names.find((name) => name.endsWith('.tgz'));
        if (!packageFile) throw updateError('PACKAGE_STAGE_FAILED', 'npm pack did not produce a package archive.');
        return path.join(directory, packageFile);
    };
    const stageTarball = await findTarball(stageDir);
    const rollbackTarball = await findTarball(rollbackDir);
    // Verify the exact archive in an isolated prefix before the global install
    // is touched. --version/--help exercise the candidate's executable path.
    await run(['npm', 'install', '--ignore-scripts', '--omit=dev', '--prefix', verifyDir, stageTarball]);
    const verifyIndex = path.join(verifyDir, 'node_modules', 'google-tools-mcp', 'dist', 'index.js');
    const verifyManifest = JSON.parse(await readFile(path.join(verifyDir, 'node_modules', 'google-tools-mcp', 'package.json'), 'utf8'));
    if (String(verifyManifest?.version) !== targetVersion) throw updateError('PACKAGE_STAGE_FAILED', 'Staged package version did not match the requested target.');
    const [versionOutput, helpOutput] = await Promise.all([
        run([process.execPath, verifyIndex, '--version']),
        run([process.execPath, verifyIndex, '--help']),
    ]);
    if (!String(versionOutput).includes(targetVersion) || !String(helpOutput).trim()) throw updateError('PACKAGE_STAGE_FAILED', 'Staged package did not pass --version and --help verification.');
    try {
        await verifyStdioCandidate({ entrypoint: verifyIndex, configDir: path.join(root, 'candidate-stdio-profile'), expectedVersion: targetVersion, timeoutMs: 20_000, env: process.env });
    } catch {
        throw updateError('PACKAGE_STAGE_FAILED', 'Staged package did not pass the isolated stdio MCP discovery and tools/list probe.');
    }
    try {
        await verifyCandidate({ verifyIndex, targetVersion, root });
    } catch {
        throw updateError('PACKAGE_STAGE_FAILED', 'Staged package did not pass the isolated authenticated MCP discovery and tools/list probe.');
    }
    return Object.freeze({ root, stageTarball, rollbackTarball, verifyIndex });
}

async function setEntry(adapter, entry) {
    await adapter.remove().catch(() => {});
    if (entry) await adapter.add(entry);
}

export async function runUpdateCore({
    configDir, profile = 'default', env = process.env, targetVersion, allowMajor = false,
    selectedClients, dryRun = false, deps = {},
} = {}) {
    if (!path.isAbsolute(String(configDir || ''))) throw updateError('INVALID_CONFIG_DIR', 'Update requires an absolute config directory.');
    if (targetVersion && !isValidSemver(targetVersion)) {
        throw updateError('INVALID_TARGET_VERSION', '--version must be a complete SemVer version such as 4.0.0; dist-tags, ranges, and partial versions are not accepted.');
    }
    const scopedEnv = { ...env, GOOGLE_MCP_PROFILE: profile, GOOGLE_MCP_CONFIG_DIR: path.resolve(configDir) };
    const run = deps.run || ((argv) => runArgv(argv, { env: { ...process.env, ...scopedEnv } }));
    const manifest = await (deps.readSetupManifest || readSetupManifest)({ configDir, readFile: deps.readFile });
    if (!manifest) throw updateError('SETUP_MANIFEST_REQUIRED', 'No managed setup manifest exists for this profile. Run setup before managed update.');
    if (manifest.profile !== profile) throw updateError('PROFILE_OWNERSHIP_UNVERIFIED', 'The managed setup manifest belongs to a different profile. Select that profile explicitly before updating.');
    if (manifest.transport === 'http' && !manifest.supervisor) {
        throw updateError('UNSUPERVISED_HTTP_SETUP', 'This HTTP setup is not supervised. Run `google-tools-mcp setup --transport http --repair` before managed update.');
    }
    const expectedSupervisor = manifest.transport === 'http'
        ? getSupervisorIdentity({ configDir, profile }) : null;
    if (manifest.transport === 'http' && manifest.supervisor !== expectedSupervisor.name) {
        throw updateError('SUPERVISOR_OWNERSHIP_UNVERIFIED', 'The managed HTTP supervisor identity does not match this profile and configuration directory. No service was changed.');
    }
    const installed = await (deps.inspectGlobalInstall || inspectGlobalInstall)({ run, readFile: deps.readFile });
    const resolvedTarget = targetVersion || await (deps.fetchLatestVersion || fetchLatestVersion)({ fetchImpl: deps.fetchImpl || globalThis.fetch });
    if (!resolvedTarget || !isValidSemver(resolvedTarget)) throw updateError('LATEST_VERSION_UNAVAILABLE', 'Could not determine a complete latest package version within the update check deadline.');
    const isMajor = major(resolvedTarget) !== null && major(installed.version) !== null && major(resolvedTarget) > major(installed.version);
    if (isMajor && !targetVersion) throw updateError('MAJOR_VERSION_REQUIRES_EXPLICIT_TARGET', 'A newer major version is available. Re-run update with --version <target> and --allow-major after reviewing the migration.');
    if (isMajor && !allowMajor) throw updateError('MAJOR_VERSION_NOT_ALLOWED', 'Major version updates require --allow-major.');
    if (compareVersions(resolvedTarget, installed.version) <= 0) return Object.freeze({ ok: true, status: 'already-current', installedVersion: installed.version, targetVersion: resolvedTarget });
    const clients = selectedClients?.length ? selectedClients : manifest.selectedClients;
    const adapters = (deps.adapters || createClientAdapters({ run, env: scopedEnv, homedir: deps.homedir })).filter((adapter) => {
        const key = adapter.name.toLowerCase().replace(/[^a-z]/g, '');
        return clients.includes(key === 'claudecode' ? 'claude' : key);
    });
    if (adapters.length !== clients.length) throw updateError('UNKNOWN_CLIENT', 'The update selection contains an unsupported client.');
    const httpStatus = manifest.transport === 'http' ? await (deps.getHttpServiceStatus || getHttpServiceStatus)({ configDir, env: scopedEnv }) : null;
    if (manifest.transport === 'http') {
        if (!httpStatus?.healthy || httpStatus.state?.supervisor !== expectedSupervisor.name) {
            throw updateError('SUPERVISOR_OWNERSHIP_UNVERIFIED', 'Managed update requires a healthy HTTP service owned by this profile’s supervisor. No service was changed.');
        }
        const supervisorStatus = await (deps.inspectSupervisor || inspectSupervisor)({ configDir, profile, env: scopedEnv, run, homedir: deps.homedir });
        if (supervisorStatus.status !== 'installed' || supervisorStatus.name !== expectedSupervisor.name) {
            throw updateError('SUPERVISOR_OWNERSHIP_UNVERIFIED', 'Managed update could not verify the profile’s installed supervisor. No service was changed.');
        }
    }
    const tokenInfo = manifest.transport === 'http' && !httpStatus?.state?.noAuth
        ? await ensureHttpToken({ configDir, env: scopedEnv, create: false }) : { token: null, path: null };
    const connection = manifest.transport === 'http' ? { transport: 'http', url: httpStatus?.state?.url, noAuth: Boolean(httpStatus?.state?.noAuth), token: tokenInfo.token, tokenPath: tokenInfo.path } : { transport: 'stdio' };
    if (manifest.transport === 'http' && !connection.url) throw updateError('SERVICE_STATE_REQUIRED', 'Managed HTTP update requires a valid service state record.');
    if (manifest.transport === 'http' && !connection.noAuth && !connection.token) throw updateError('SERVICE_STATE_REQUIRED', 'Managed HTTP update requires its protected bearer-token file.');
    const originals = [];
    for (const adapter of adapters) {
        // eslint-disable-next-line no-await-in-loop -- read all conflicts before changing package state.
        if (!await adapter.detect()) throw updateError('CLIENT_NOT_INSTALLED', `${adapter.name} is not installed or cannot be inspected.`);
        // eslint-disable-next-line no-await-in-loop -- read all conflicts before changing package state.
        const current = await adapter.get();
        if (current.status === 'unknown') throw updateError('CLIENT_INSPECTION_FAILED', `${adapter.name} configuration could not be inspected.`);
        if (current.status === 'found' && !ownedEntry(current.entry, manifest.transport, connection.url)) throw updateError('CLIENT_CONFLICT', `${adapter.name} has a customized google MCP entry. It was preserved; no update was applied.`);
        originals.push({ adapter, entry: current.status === 'found' ? current.entry : null });
    }
    const plan = { profile, transport: manifest.transport, installedVersion: installed.version, targetVersion: resolvedTarget, clients, major: isMajor };
    if (dryRun) return Object.freeze({ ok: true, dryRun: true, plan });
    const staged = await stagePackage({ targetVersion: resolvedTarget, installed, run, mkdtemp: deps.mkdtemp, readdir: deps.readdir,
        readFile: deps.readFile, verifyCandidate: deps.verifyCandidate, verifyStdioCandidate: deps.verifyStdioCandidate });
    const backupRecord = { profile, startedAt: new Date().toISOString(), installedVersion: installed.version, targetVersion: resolvedTarget,
        clients: originals.map(({ adapter, entry }) => ({ client: adapter.name, entry })), transport: manifest.transport };
    const backupPath = path.join(updateDirectory(configDir), `${backupRecord.startedAt.replace(/[:.]/g, '-')}.json`);
    await atomicPrivateJson(backupPath, backupRecord, deps.fileOps);
    let stopped = false;
    let supervisorQuiesced = false;
    let updated = false;
    let replacementSupervisor;
    let replacementSupervisorInstallAttempted = false;
    const lifecycleLock = manifest.transport === 'http'
        ? await (deps.acquireHttpServiceStartLock || acquireHttpServiceStartLock)({ configDir }) : null;
    try {
        if (manifest.transport === 'http') {
            await (deps.quiesceSupervisor || quiesceSupervisor)({ configDir, profile, env: scopedEnv, run, homedir: deps.homedir });
            supervisorQuiesced = true;
            const stop = await (deps.stopHttpService || stopHttpService)({ configDir, env: scopedEnv, heldLock: lifecycleLock });
            if (!['stopped', 'not-running', 'stale-state-removed'].includes(stop.status)) throw updateError('OWNED_SERVICE_STOP_FAILED', `Owned HTTP service did not stop (${stop.status}).`);
            stopped = true;
        }
        updated = true;
        await run(['npm', 'install', '-g', staged.stageTarball]);
        const replacement = { command: process.execPath, args: [path.join(installed.packageDir, 'dist', 'index.js')], source: 'global' };
        const installedManifest = JSON.parse(await (deps.readFile || fs.readFile)(path.join(installed.packageDir, 'package.json'), 'utf8'));
        if (String(installedManifest?.version) !== resolvedTarget) throw updateError('UPDATED_SERVICE_VERIFY_FAILED', 'Global package version did not match the staged target after installation.');
        const [globalVersion, globalHelp] = await Promise.all([
            run([process.execPath, replacement.args[0], '--version']), run([process.execPath, replacement.args[0], '--help']),
        ]);
        if (!String(globalVersion).includes(resolvedTarget) || !String(globalHelp).trim()) throw updateError('UPDATED_SERVICE_VERIFY_FAILED', 'Installed package did not pass --version and --help verification.');
        if (manifest.transport === 'http') {
            replacementSupervisorInstallAttempted = true;
            const supervisor = await (deps.installSupervisor || installSupervisor)({ configDir, profile, launch: replacement, env: scopedEnv, run, fileOps: deps.fileOps, homedir: deps.homedir });
            replacementSupervisor = supervisor;
            const installedSupervisor = await (deps.inspectSupervisor || inspectSupervisor)({ configDir, profile, env: scopedEnv, run, homedir: deps.homedir });
            const service = await (deps.waitForHttpService || waitForHttpService)({ configDir, env: scopedEnv, expectedVersion: resolvedTarget });
            if (installedSupervisor.status !== 'installed' || !service.healthy || service.identity?.version !== resolvedTarget) {
                throw updateError('UPDATED_SERVICE_VERIFY_FAILED', 'Updated service did not pass supervised authenticated discovery.');
            }
            const verified = await (deps.getHttpServiceStatus || getHttpServiceStatus)({ configDir, env: scopedEnv });
            if (verified.state?.supervisor !== supervisor.name) throw updateError('UPDATED_SERVICE_VERIFY_FAILED', 'Updated service did not prove ownership by the installed supervisor.');
        }
        for (const original of originals) {
            const desired = buildClientEntry(original.adapter.name, { ...connection, launch: replacement });
            // eslint-disable-next-line no-await-in-loop -- each write is reversible from originals.
            await setEntry(original.adapter, desired);
            // eslint-disable-next-line no-await-in-loop -- validate exact client entry.
            const verified = await original.adapter.get();
            if (verified.status !== 'found' || !entriesEqual(verified.entry, desired)) throw updateError('CLIENT_VERIFY_FAILED', `${original.adapter.name} did not retain the updated managed entry.`);
        }
        await (deps.writeSetupManifest || writeSetupManifest)({ configDir, profile, transport: manifest.transport, selectedClients: clients,
            supervisor: replacementSupervisor?.name || manifest.supervisor });
        return Object.freeze({ ok: true, status: 'updated', ...plan, backupPath, clients: originals.map(({ adapter }) => adapter.name) });
    } catch (cause) {
        const rollback = { package: 'not-needed', service: 'not-needed', clients: [] };
        let rollbackQuiesced = !replacementSupervisorInstallAttempted;
        // installSupervisor enables/runs the replacement definition. If a
        // later readiness/client check fails, quiesce it again before stopping
        // the process or restoring the old package so auto-restart cannot race
        // those restoration steps.
        if (manifest.transport === 'http' && replacementSupervisorInstallAttempted) {
            try {
                await (deps.quiesceSupervisor || quiesceSupervisor)({ configDir, profile, env: scopedEnv, run, homedir: deps.homedir });
                supervisorQuiesced = true;
                rollbackQuiesced = true;
            } catch { rollback.service = 'rollback-quiesce-failed'; }
        }
        if (manifest.transport === 'http' && (updated || stopped)) {
            if (rollbackQuiesced) {
                try {
                    await (deps.stopHttpService || stopHttpService)({ configDir, env: scopedEnv, heldLock: lifecycleLock });
                } catch { rollback.service = 'rollback-stop-failed'; }
            }
        }
        if (updated) {
            try { await run(['npm', 'install', '-g', staged.rollbackTarball]); rollback.package = 'restored'; }
            catch { rollback.package = 'restore-failed'; }
        }
        for (const original of originals) {
            // eslint-disable-next-line no-await-in-loop -- each captured entry gets an independent restore attempt.
            try {
                await setEntry(original.adapter, original.entry);
                const verified = await original.adapter.get();
                rollback.clients.push({ client: original.adapter.name, restored: original.entry ? verified.status === 'found' && entriesEqual(verified.entry, original.entry) : verified.status === 'missing' });
            } catch { rollback.clients.push({ client: original.adapter.name, restored: false }); }
        }
        if (manifest.transport === 'http' && stopped) {
            try {
                await (deps.installSupervisor || installSupervisor)({ configDir, profile, launch: installed.launch, env: scopedEnv, run, fileOps: deps.fileOps, homedir: deps.homedir });
                const restoredService = await (deps.waitForHttpService || waitForHttpService)({ configDir, env: scopedEnv, expectedVersion: installed.version });
                if (!restoredService.healthy || restoredService.identity?.version !== installed.version) throw new Error('Rollback service verification failed.');
                rollback.service = 'restored';
            } catch { rollback.service = rollback.service === 'rollback-stop-failed' ? 'restore-failed-after-stop-failure' : 'restore-failed'; }
        }
        if (manifest.transport === 'http' && supervisorQuiesced && rollback.service !== 'restored') {
            try {
                await (deps.resumeSupervisor || resumeSupervisor)({ configDir, profile, env: scopedEnv, run, homedir: deps.homedir });
                if (rollback.service === 'not-needed') rollback.service = 'supervisor-resumed';
            } catch { rollback.service = 'supervisor-resume-failed'; }
        }
        const failure = cause?.[PUBLIC_ERROR_BRAND]
            ? updateError(cause.code, cause.message)
            : updateError('UPDATE_FAILED', 'Managed update failed.');
        failure.rollback = rollback;
        throw failure;
    } finally {
        await lifecycleLock?.release();
        await fs.rm(staged.root, { recursive: true, force: true }).catch(() => {});
    }
}
