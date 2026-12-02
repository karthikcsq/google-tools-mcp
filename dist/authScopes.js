import { methodScopes } from './googleMethodScopes.js';
import { publicError } from './errors.js';

const names = {
    docs: ['documents'],
    drive: ['drive'],
    sheets: ['spreadsheets'],
    script: ['script.external_request'],
    'gmail-delete': ['gmail.messages.delete'],
    gmail: ['gmail.modify', 'gmail.compose', 'gmail.send', 'gmail.settings.basic', 'gmail.settings.sharing'],
    calendar: ['calendar'],
    forms: ['forms.body', 'forms.body.readonly', 'forms.responses.readonly'],
    slides: ['presentations'],
    tasks: ['tasks'],
    contacts: ['contacts.readonly'],
    serviceusage: ['service.management'],
};

export const SERVICE_SCOPES = Object.fromEntries(Object.entries(names).map(([service, scopes]) =>
    [service, scopes.map(scope => scope.startsWith('https://') ? scope : 'https://www.googleapis.com/auth/' + scope)]));
const dependencies = { docs: ['drive'], slides: ['drive'], sheets: ['drive'], script: ['docs'] };

export function requestedScopes(service) {
    return [...SERVICE_SCOPES[service], ...(dependencies[service] ?? []).flatMap(key => SERVICE_SCOPES[key])];
}

export const SCOPES = Object.entries(SERVICE_SCOPES).filter(([name]) => name !== 'gmail-delete' && name !== 'contacts').flatMap(([, scopes]) => scopes);
export function configuredScopes(env = process.env) {
    return env.GOOGLE_MCP_CONTACTS === '1' ? [...SCOPES, ...SERVICE_SCOPES.contacts] : SCOPES;
}

const missingScopes = new WeakMap();
export const getMissingScope = error => missingScopes.get(error);

export function checkServiceScope(client, service, accepted = SERVICE_SCOPES[service]) {
    const granted = client?.grantedScopes ?? client?.credentials?.scopes;
    // Older credentials may have no scope record. Google enforces those grants.
    if (!Array.isArray(granted)) return;
    if (accepted.some(scope => granted.includes(scope))) return;
    let target = service;
    if (!requestedScopes(service).some(scope => accepted.includes(scope)) && service === 'gmail'
        && SERVICE_SCOPES['gmail-delete'].some(scope => accepted.includes(scope))) target = 'gmail-delete';
    if (!requestedScopes(target).some(scope => accepted.includes(scope))) {
        const error = publicError('This operation requires a Google permission outside the supported ' + service + ' consent request.');
        missingScopes.set(error, Object.freeze({ code: 'UNSUPPORTED_SCOPE', service }));
        throw error;
    }
    const command = 'npx google-tools-mcp auth --service ' + target;
    const error = publicError('Google access is missing for ' + service + '. Run ' + command + ' in a terminal.');
    missingScopes.set(error, Object.freeze({ code: 'MISSING_SCOPE', service, command }));
    throw error;
}

export function guardMethods(api, service, client) {
    for (const [path, scopes] of Object.entries(methodScopes[service])) {
        const parts = path.split('.');
        const name = parts.pop();
        const resource = parts.reduce((object, key) => object?.[key], api);
        const method = resource?.[name];
        if (typeof method !== 'function') continue;
        resource[name] = async function (...args) {
            try {
                checkServiceScope(client, service, scopes);
            } catch (error) {
                if (!client.reloadGrant || !await client.reloadGrant()) throw error;
                checkServiceScope(client, service, scopes);
            }
            return method.apply(resource, args);
        };
    }
    return api;
}

export function parseAuthService(args) {
    if (!args.length) return undefined;
    if (args.length !== 2 || args[0] !== '--service' || !Object.hasOwn(SERVICE_SCOPES, args[1])) {
        throw new Error('Usage: google-tools-mcp auth [--service SERVICE]. Choose from ' + Object.keys(SERVICE_SCOPES).join(', '));
    }
    return args[1];
}
