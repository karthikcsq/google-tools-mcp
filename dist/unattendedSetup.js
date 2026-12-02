import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function invalid(input, message) {
    throw Object.assign(new Error(message), { input: Array.isArray(input) ? input : [input] });
}

export function parseSetupOptions(args, env = process.env) {
    const string = { type: 'string' };
    const { values } = parseArgs({ args, options: {
        'non-interactive': { type: 'boolean' }, json: { type: 'boolean' },
        'oauth-client': string, 'client-id': string, 'client-secret': string,
        profile: string, transport: string, port: string,
        client: { ...string, multiple: true }, service: { ...string, multiple: true },
    } });
    const list = value => (value || []).flatMap(item => item.split(','));
    const issues = {};
    const clients = list(values.client ?? [env.GOOGLE_MCP_CLIENTS || '']).map(name => name === 'claude-code' ? 'claude' : name);
    if (!clients.every(name => ['claude', 'codex'].includes(name))) issues['--client'] = 'Choose --client codex or --client claude (repeat to select both).';
    const transport = values.transport ?? env.GOOGLE_MCP_TRANSPORT;
    if (!['http', 'stdio'].includes(transport)) issues['--transport'] = 'Choose --transport stdio or http.';
    const profile = values.profile ?? env.GOOGLE_MCP_PROFILE;
    if (profile !== undefined && (!/^[a-z\d_.-]{1,80}$/i.test(profile) || ['.', '..'].includes(profile))) issues['--profile'] = 'Choose a plain profile name.';
    const services = list(values.service ?? (env.GOOGLE_MCP_SERVICES ? [env.GOOGLE_MCP_SERVICES] : []));
    if (services.some(name => name !== 'contacts')) issues['--service'] = 'Supported optional service: contacts.';
    const port = values.port ?? env.GOOGLE_MCP_PORT;
    if (port !== undefined && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) issues['--port'] = 'Choose a port from 1 through 65535.';
    if (Object.keys(issues).length) {
        if (!(values['oauth-client'] || env.GOOGLE_MCP_OAUTH_CLIENT || ((values['client-id'] || env.GOOGLE_CLIENT_ID) && (values['client-secret'] || env.GOOGLE_CLIENT_SECRET)))) issues['--oauth-client'] = 'Supply Desktop OAuth credentials.';
        invalid(Object.keys(issues), Object.values(issues).join(' '));
    }
    return { clients: [...new Set(clients)], transport, profile, port, services, json: values.json ?? env.GOOGLE_MCP_JSON === '1',
        file: values['oauth-client'] ?? env.GOOGLE_MCP_OAUTH_CLIENT, id: values['client-id'] ?? env.GOOGLE_CLIENT_ID,
        secret: values['client-secret'] ?? env.GOOGLE_CLIENT_SECRET };
}

export async function configure(options, { adapters: suppliedAdapters } = {}) {
    const { getConfigDir } = await import('./config.js');
    const { configureTransport, mergeCredentialEnv, backupClientEntry, existingLaunchTarget } = await import('./setup.js');
    const { buildClientEntry, createClientAdapters, reconcileClientEntry } = await import('./clientAdapters.js');
    const { readSetupManifest, writeSetupManifest } = await import('./service/setupManifest.js');
    const configDir = getConfigDir();
    const values = {};
    let id = options.id ?? process.env.GOOGLE_CLIENT_ID;
    let secret = options.secret ?? process.env.GOOGLE_CLIENT_SECRET;
    if (options.file) {
        let credentials;
        try { credentials = JSON.parse(await readFile(options.file, 'utf8')).installed; }
        catch { invalid('--oauth-client', 'Supply a readable Google Desktop OAuth client JSON file.'); }
        id = credentials?.client_id;
        secret = credentials?.client_secret;
    }
    for (const [key, value] of Object.entries({ GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret })) {
        if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) invalid('--oauth-client', 'Supply Desktop OAuth JSON with --oauth-client, or both --client-id and --client-secret.');
        values[key] = value;
    }
    const adapters = suppliedAdapters ?? createClientAdapters();
    const selected = [];
    for (const name of options.clients) {
        const adapter = adapters.find(item => item.name === (name === 'codex' ? 'Codex' : 'Claude Code'));
        if (!await adapter.detect()) invalid('--client', 'Install the selected ' + adapter.name + ' CLI before setup.');
        selected.push(adapter);
    }
    values.GOOGLE_MCP_PORT = options.port ?? null;
    values.GOOGLE_MCP_CONTACTS = options.services.includes('contacts') ? '1' : null;
    const envPath = path.join(configDir, '.env');
    const changes = [];
    let launch = await existingLaunchTarget();
    if (!launch) {
        const entry = fileURLToPath(new URL('./index.js', import.meta.url));
        if (entry.split(path.sep).includes('_npx')) throw new Error('Install google-tools-mcp globally, then rerun setup.');
        launch = { command: process.execPath, args: [entry] };
    }
    const env = { ...process.env };
    for (const [key, value] of Object.entries(values)) {
        if (value === null) delete env[key];
        else env[key] = value;
    }
    if (options.transport === 'http') {
        const { readHttpState, isProcessAlive } = await import('./httpState.js');
        const { resolveHttpServiceConfig } = await import('./httpLifecycle.js');
        const state = await readHttpState({ configDir });
        if (state && isProcessAlive(state.pid) && state.port !== resolveHttpServiceConfig(env).port) {
            throw new Error('Run google-tools-mcp stop before changing the shared HTTP port, then rerun setup.');
        }
    }
    const snapshot = await readFile(envPath, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    const transport = await configureTransport(launch, {
        env, select: async () => options.transport, persistTransport: async () => {},
    });
    let configChanged = false;
    try {
        values.GOOGLE_MCP_TRANSPORT = transport.transport;
        configChanged = await mergeCredentialEnv(envPath, values);
        if (configChanged) changes.push('profile configuration');
        if (transport.serviceStatus === 'started') changes.push('shared HTTP service');
        const previous = await readSetupManifest({ configDir });
        const selectedClients = new Set(previous?.selectedClients || []);
        const clients = {};
        const replacedProfile = {};
        for (const adapter of selected) {
            const desired = buildClientEntry(adapter.name, { launch, ...transport });
            const result = await reconcileClientEntry(adapter, desired, {
                ...transport, registerHttpBearer: true, backup: current => backupClientEntry(adapter, current.entry),
            });
            if (!result.ok) {
                throw new Error(adapter.name + ' registration failed (' + result.status + '). Inspect its existing google entry and rerun setup.');
            }
            const name = adapter.name === 'Codex' ? 'codex' : 'claude';
            if (result.status === 'replaced' && !result.current.entry.url) {
                const old = result.current.entry.env?.GOOGLE_MCP_PROFILE || 'default';
                if (old !== (options.profile || 'default')) replacedProfile[name] = old;
            }
            clients[name] = result.status;
            if (result.status !== 'unchanged') changes.push(name);
            const newSelection = !selectedClients.has(name);
            selectedClients.add(name);
            if (newSelection || previous?.transport !== transport.transport) {
                await writeSetupManifest({ configDir, profile: options.profile || 'default', transport: transport.transport,
                    selectedClients: [...selectedClients], supervisor: transport.transport === 'http' ? previous?.supervisor : null });
                if (!changes.includes('manifest')) changes.push('manifest');
            }
        }
        const next = ['Authorize the profile with auth start, then run doctor --json.'];
        for (const [client, profile] of Object.entries(replacedProfile)) next.push(client + ' previously used profile ' + profile + '.');
        if (clients.codex && transport.token) next.unshift('Provide GOOGLE_MCP_HTTP_TOKEN in the environment that launches Codex.');
        return { ok: true, changes, clients, replacedProfile, next, summary: [changes.length ? 'Updated ' + changes.join(', ') + '.' : 'Already configured.', ...next].join(' ') };
    } catch (error) {
        try {
            if (transport.serviceStatus === 'started') {
                const { stopHttpService } = await import('./httpLifecycle.js');
                const { readHttpState } = await import('./httpState.js');
                const state = await readHttpState({ configDir });
                if (state && state.pid === transport.servicePid) {
                    const stopped = await stopHttpService({ configDir, env });
                    if (!['stopped', 'not-running', 'stale-state-removed'].includes(stopped.status)) {
                        throw new Error(error.message + ' Cleanup failed (' + stopped.status + '). Run google-tools-mcp stop.');
                    }
                }
            }
        } finally {
            if (configChanged) {
                const { restoreEffectiveTransport } = await import('./service/setupManifest.js');
                await restoreEffectiveTransport({ target: envPath, previous: snapshot });
            }
        }
        error.changes = changes.filter(change => change !== 'profile configuration' && change !== 'shared HTTP service');
        throw error;
    }
}
