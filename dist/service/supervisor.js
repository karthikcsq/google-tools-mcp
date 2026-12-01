// Per-user supervisor integration for the shared HTTP process.  This module
// only ever executes argv arrays through an injectable runner.  It never
// sends a constructed command string to a shell and never persists a bearer
// token or OAuth secret.
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runArgv } from '../shellSafe.js';

const SUPERVISOR_SCHEMA_VERSION = 1;
const SERVICE_PREFIX = 'google-tools-mcp';
const RUNTIME_FILE = 'http-service-runtime.json';
const MANIFEST_FILE = 'http-service-supervisor.json';
const WINDOWS_XML_FILE = 'http-service-task.xml';

function safeProfile(profile) {
    const value = String(profile || 'default').trim() || 'default';
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(value) || value === '.' || value === '..') {
        throw new Error('A supervised service profile must contain only letters, numbers, dot, underscore, or dash.');
    }
    return value;
}

function xml(value) {
    return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function taskArgument(value) {
    const text = String(value);
    return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
}

function systemdArgument(value) {
    return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '$$')}"`;
}

function plistArray(values) {
    return values.map((value) => `      <string>${xml(value)}</string>`).join('\n');
}

function identityConfigDir(configDir, platform) {
    const supplied = String(configDir || '').trim();
    if (!path.isAbsolute(supplied)) throw new Error('Supervisor configuration requires an absolute configDir.');
    const resolved = path.resolve(supplied);
    // Windows paths are case-insensitive. Normalizing case keeps the same
    // config directory from acquiring a second scheduled-task identity solely
    // because a caller used a differently cased drive letter or folder.
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function getSupervisorIdentity({ configDir, profile = 'default', platform = process.platform } = {}) {
    const selectedProfile = safeProfile(profile);
    const scope = createHash('sha256').update(`${identityConfigDir(configDir, platform)}\0${selectedProfile}`).digest('hex').slice(0, 12);
    const slug = `${SERVICE_PREFIX}-${selectedProfile}-${scope}`;
    if (platform === 'win32') return Object.freeze({ profile: selectedProfile, scope, name: `GoogleToolsMcp-${selectedProfile}-${scope}`, label: slug, unit: `${slug}.service` });
    return Object.freeze({ profile: selectedProfile, scope, name: slug, label: `com.${slug}`, unit: `${slug}.service` });
}

export function getSupervisorPaths({
    configDir, profile = 'default', platform = process.platform, env = process.env, homedir = os.homedir,
} = {}) {
    if (!path.isAbsolute(String(configDir || ''))) throw new Error('Supervisor configuration requires an absolute configDir.');
    const resolvedConfigDir = path.resolve(configDir);
    const identity = getSupervisorIdentity({ configDir: resolvedConfigDir, profile, platform });
    const home = homedir();
    const userConfigHome = String(env.XDG_CONFIG_HOME || path.join(home, '.config'));
    return Object.freeze({
        ...identity,
        configDir: resolvedConfigDir,
        runtimePath: path.join(resolvedConfigDir, RUNTIME_FILE),
        manifestPath: path.join(resolvedConfigDir, MANIFEST_FILE),
        taskXmlPath: path.join(resolvedConfigDir, WINDOWS_XML_FILE),
        plistPath: path.join(home, 'Library', 'LaunchAgents', `${identity.label}.plist`),
        unitPath: path.join(userConfigHome, 'systemd', 'user', identity.unit),
    });
}

function allowedEnvironment(env, { profile, configDir }) {
    const values = {
        GOOGLE_MCP_TRANSPORT: 'http',
        GOOGLE_MCP_PROFILE: profile,
        GOOGLE_MCP_CONFIG_DIR: configDir,
    };
    for (const key of [
        'GOOGLE_MCP_PORT', 'GOOGLE_MCP_ENDPOINT', 'GOOGLE_MCP_HTTP_HOST',
        'GOOGLE_MCP_HTTP_NO_AUTH', 'GOOGLE_MCP_HTTP_ALLOWED_ORIGINS',
        'SERVICE_ACCOUNT_PATH', 'GOOGLE_IMPERSONATE_USER',
    ]) {
        if (env[key] !== undefined && String(env[key]).trim()) values[key] = String(env[key]);
    }
    return Object.freeze(values);
}

/**
 * Validate and serialize the launch inputs before a platform manager sees
 * them. The manager always invokes Node and the package's supervised entry
 * by absolute path, so platform files contain no command shell syntax.
 */
export function buildSupervisedServiceRuntime({ configDir, profile, launch, env = process.env } = {}) {
    const selectedProfile = safeProfile(profile);
    const resolvedConfigDir = path.resolve(String(configDir || ''));
    const command = String(launch?.command || '').trim();
    const args = Array.isArray(launch?.args) ? launch.args.map(String) : [];
    const entryPath = args.find((argument) => path.isAbsolute(argument) && /[\\/]dist[\\/]index\.js$/i.test(argument));
    if (!path.isAbsolute(command) || !entryPath) {
        throw new Error('Supervisor installation requires an absolute Node executable and an absolute dist/index.js launch path.');
    }
    const supervisedEntryPath = fileURLToPath(new URL('./supervisedEntry.js', import.meta.url));
    return Object.freeze({
        schemaVersion: SUPERVISOR_SCHEMA_VERSION,
        configDir: resolvedConfigDir,
        profile: selectedProfile,
        nodePath: path.resolve(command),
        entryPath: path.resolve(entryPath),
        supervisedEntryPath,
        environment: allowedEnvironment(env, { profile: selectedProfile, configDir: resolvedConfigDir }),
    });
}

export function buildWindowsTaskXml(runtime, { workingDirectory = runtime.configDir } = {}) {
    const args = [runtime.supervisedEntryPath, '--config', runtime.runtimePath].map(taskArgument).join(' ');
    return `<?xml version="1.0" encoding="UTF-8"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><StartWhenAvailable>true</StartWhenAvailable><RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure></Settings>
  <Actions Context="Author"><Exec><Command>${xml(runtime.nodePath)}</Command><Arguments>${xml(args)}</Arguments><WorkingDirectory>${xml(workingDirectory)}</WorkingDirectory></Exec></Actions>
</Task>\n`;
}

export function buildLaunchAgentPlist(runtime, paths) {
    const envLines = Object.entries(runtime.environment).map(([key, value]) => `    <key>${xml(key)}</key><string>${xml(value)}</string>`).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(paths.label)}</string>
  <key>ProgramArguments</key><array>
${plistArray([runtime.nodePath, runtime.supervisedEntryPath, '--config', runtime.runtimePath])}
  </array>
  <key>WorkingDirectory</key><string>${xml(runtime.configDir)}</string>
  <key>EnvironmentVariables</key><dict>
${envLines}
  </dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>\n`;
}

export function buildSystemdUnit(runtime, paths) {
    const environment = Object.entries(runtime.environment).map(([key, value]) => `Environment=${systemdArgument(`${key}=${value}`)}`).join('\n');
    const execStart = [runtime.nodePath, runtime.supervisedEntryPath, '--config', runtime.runtimePath].map(systemdArgument).join(' ');
    return `[Unit]
Description=google-tools-mcp shared HTTP service (${runtime.profile})
After=network.target

[Service]
Type=simple
WorkingDirectory=${systemdArgument(runtime.configDir)}
${environment}
ExecStart=${execStart}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

async function ensurePrivateDir(dir, { mkdir = fs.mkdir, chmod = fs.chmod } = {}) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700).catch((error) => { if (process.platform !== 'win32') throw error; });
}

async function atomicPrivateWrite(filePath, content, { mkdir = fs.mkdir, chmod = fs.chmod, writeFile = fs.writeFile, rename = fs.rename, unlink = fs.unlink } = {}) {
    await ensurePrivateDir(path.dirname(filePath), { mkdir, chmod });
    const temporary = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    try {
        await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await chmod(temporary, 0o600).catch((error) => { if (process.platform !== 'win32') throw error; });
        await rename(temporary, filePath);
        await chmod(filePath, 0o600).catch((error) => { if (process.platform !== 'win32') throw error; });
    } finally { await unlink(temporary).catch(() => {}); }
}

function manifest(runtime, paths, platform) {
    return JSON.stringify({ schemaVersion: SUPERVISOR_SCHEMA_VERSION, platform, profile: runtime.profile,
        name: paths.name, label: paths.label, unit: paths.unit, runtimePath: paths.runtimePath, entryPath: runtime.entryPath,
    }, null, 2) + '\n';
}

export async function installSupervisor({
    configDir, profile = 'default', launch, env = process.env, platform = process.platform,
    uid = typeof process.getuid === 'function' ? process.getuid() : undefined,
    run = runArgv, fileOps = {}, homedir,
} = {}) {
    const paths = getSupervisorPaths({ configDir, profile, platform, env, homedir });
    const baseRuntime = buildSupervisedServiceRuntime({ configDir, profile, launch, env });
    const runtime = { ...baseRuntime, runtimePath: paths.runtimePath,
        environment: { ...baseRuntime.environment, GOOGLE_MCP_SERVICE_SUPERVISOR: paths.name } };
    await atomicPrivateWrite(paths.runtimePath, `${JSON.stringify(runtime, null, 2)}\n`, fileOps);
    if (platform === 'win32') {
        await atomicPrivateWrite(paths.taskXmlPath, buildWindowsTaskXml(runtime), fileOps);
        await run(['schtasks', '/Create', '/TN', paths.name, '/XML', paths.taskXmlPath, '/F']);
        await run(['schtasks', '/Run', '/TN', paths.name]);
    } else if (platform === 'darwin') {
        await atomicPrivateWrite(paths.plistPath, buildLaunchAgentPlist(runtime, paths), fileOps);
        const target = `gui/${uid}/${paths.label}`;
        await run(['launchctl', 'bootout', target]).catch(() => {});
        await run(['launchctl', 'bootstrap', `gui/${uid}`, paths.plistPath]);
    } else if (platform === 'linux') {
        await atomicPrivateWrite(paths.unitPath, buildSystemdUnit(runtime, paths), fileOps);
        await run(['systemctl', '--user', 'daemon-reload']);
        await run(['systemctl', '--user', 'enable', '--now', paths.unit]);
    } else {
        throw new Error(`Unsupported supervisor platform: ${platform}`);
    }
    await atomicPrivateWrite(paths.manifestPath, manifest(runtime, paths, platform), fileOps);
    return Object.freeze({ status: 'installed', platform, profile: runtime.profile, name: paths.name, runtimePath: paths.runtimePath });
}

export async function inspectSupervisor({ configDir, profile = 'default', env = process.env, platform = process.platform, uid = typeof process.getuid === 'function' ? process.getuid() : undefined, run = runArgv, homedir } = {}) {
    const paths = getSupervisorPaths({ configDir, profile, platform, env, homedir });
    try {
        if (platform === 'win32') await run(['schtasks', '/Query', '/TN', paths.name, '/FO', 'LIST']);
        else if (platform === 'darwin') await run(['launchctl', 'print', `gui/${uid}/${paths.label}`]);
        else if (platform === 'linux') await run(['systemctl', '--user', 'is-enabled', paths.unit]);
        else throw new Error(`Unsupported supervisor platform: ${platform}`);
        return Object.freeze({ status: 'installed', platform, profile: paths.profile, name: paths.name });
    } catch {
        return Object.freeze({ status: 'not-installed', platform, profile: paths.profile, name: paths.name });
    }
}

/** Capture the definition actually registered with the per-user manager before
 * replacing it. Runtime/manifest files are captured separately by setup; this
 * protects against a manager definition that differs from those local files. */
export async function snapshotSupervisorDefinition({
    configDir, profile = 'default', env = process.env, platform = process.platform,
    run = runArgv, readFile = fs.readFile, homedir,
} = {}) {
    const paths = getSupervisorPaths({ configDir, profile, platform, env, homedir });
    const status = await inspectSupervisor({ configDir, profile, env, platform, run, homedir });
    if (status.status !== 'installed') return Object.freeze({ installed: false, platform, name: paths.name });
    try {
        const definition = platform === 'win32'
            ? await run(['schtasks', '/Query', '/TN', paths.name, '/XML'])
            : await readFile(platform === 'darwin' ? paths.plistPath : paths.unitPath, 'utf8');
        if (!String(definition || '').trim()) throw new Error('Supervisor definition was empty.');
        return Object.freeze({ installed: true, platform, name: paths.name, definition: String(definition) });
    } catch {
        const error = new Error('Existing per-user supervisor could not be backed up.');
        error.code = 'SUPERVISOR_SNAPSHOT_FAILED';
        throw error;
    }
}

/** Restore exactly the platform manager definition captured before setup
 * replacement. This never constructs a shell command or guesses a task name. */
export async function restoreSupervisorDefinition({
    configDir, profile = 'default', snapshot, env = process.env, platform = process.platform,
    uid = typeof process.getuid === 'function' ? process.getuid() : undefined,
    run = runArgv, fileOps = {}, homedir,
} = {}) {
    const paths = getSupervisorPaths({ configDir, profile, platform, env, homedir });
    if (!snapshot?.installed || snapshot.platform !== platform || snapshot.name !== paths.name || !String(snapshot.definition || '').trim()) {
        throw new Error('Supervisor rollback definition is unavailable.');
    }
    if (platform === 'win32') {
        await atomicPrivateWrite(paths.taskXmlPath, snapshot.definition, fileOps);
        await run(['schtasks', '/Create', '/TN', paths.name, '/XML', paths.taskXmlPath, '/F']);
        await run(['schtasks', '/Run', '/TN', paths.name]);
    } else if (platform === 'darwin') {
        await atomicPrivateWrite(paths.plistPath, snapshot.definition, fileOps);
        const target = `gui/${uid}/${paths.label}`;
        await run(['launchctl', 'bootout', target]).catch(() => {});
        await run(['launchctl', 'bootstrap', `gui/${uid}`, paths.plistPath]);
    } else if (platform === 'linux') {
        await atomicPrivateWrite(paths.unitPath, snapshot.definition, fileOps);
        await run(['systemctl', '--user', 'daemon-reload']);
        await run(['systemctl', '--user', 'enable', '--now', paths.unit]);
    } else throw new Error(`Unsupported supervisor platform: ${platform}`);
    return Object.freeze({ status: 'restored', platform, profile: paths.profile, name: paths.name });
}

/** Disable automatic restarts without deleting the owned service definition.
 * Update transactions call this before stopping the verified service PID. */
export async function quiesceSupervisor({ configDir, profile = 'default', env = process.env, platform = process.platform, uid = typeof process.getuid === 'function' ? process.getuid() : undefined, run = runArgv, homedir } = {}) {
    const paths = getSupervisorPaths({ configDir, profile, platform, env, homedir });
    if (platform === 'win32') await run(['schtasks', '/Change', '/TN', paths.name, '/Disable']);
    else if (platform === 'darwin') await run(['launchctl', 'bootout', `gui/${uid}/${paths.label}`]);
    else if (platform === 'linux') await run(['systemctl', '--user', 'disable', '--now', paths.unit]);
    else throw new Error(`Unsupported supervisor platform: ${platform}`);
    return Object.freeze({ status: 'quiesced', platform, profile: paths.profile, name: paths.name });
}

/** Re-enable the same already-written platform definition after a stop/update. */
export async function resumeSupervisor({ configDir, profile = 'default', env = process.env, platform = process.platform, uid = typeof process.getuid === 'function' ? process.getuid() : undefined, run = runArgv, homedir } = {}) {
    const paths = getSupervisorPaths({ configDir, profile, platform, env, homedir });
    if (platform === 'win32') {
        await run(['schtasks', '/Change', '/TN', paths.name, '/Enable']);
        await run(['schtasks', '/Run', '/TN', paths.name]);
    } else if (platform === 'darwin') await run(['launchctl', 'bootstrap', `gui/${uid}`, paths.plistPath]);
    else if (platform === 'linux') {
        await run(['systemctl', '--user', 'daemon-reload']);
        await run(['systemctl', '--user', 'enable', '--now', paths.unit]);
    } else throw new Error(`Unsupported supervisor platform: ${platform}`);
    return Object.freeze({ status: 'resumed', platform, profile: paths.profile, name: paths.name });
}

export async function removeSupervisor({
    configDir, profile = 'default', env = process.env, platform = process.platform,
    uid = typeof process.getuid === 'function' ? process.getuid() : undefined,
    run = runArgv, unlink = fs.unlink, homedir,
} = {}) {
    const paths = getSupervisorPaths({ configDir, profile, platform, env, homedir });
    if (platform === 'win32') await run(['schtasks', '/Delete', '/TN', paths.name, '/F']).catch(() => {});
    else if (platform === 'darwin') await run(['launchctl', 'bootout', `gui/${uid}/${paths.label}`]).catch(() => {});
    else if (platform === 'linux') {
        await run(['systemctl', '--user', 'disable', '--now', paths.unit]).catch(() => {});
        await run(['systemctl', '--user', 'daemon-reload']).catch(() => {});
    } else throw new Error(`Unsupported supervisor platform: ${platform}`);
    const ownedFiles = [paths.runtimePath, paths.manifestPath, platform === 'win32' ? paths.taskXmlPath : platform === 'darwin' ? paths.plistPath : paths.unitPath];
    await Promise.all(ownedFiles.map((filePath) => unlink(filePath).catch(() => {})));
    return Object.freeze({ status: 'removed', platform, profile: paths.profile, name: paths.name });
}
