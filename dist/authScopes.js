import { publicError } from './errors.js';

const names = {
    docs: ['documents'],
    drive: ['drive'],
    sheets: ['spreadsheets'],
    script: ['script.external_request'],
    gmail: ['gmail.modify', 'gmail.compose', 'gmail.send', 'gmail.settings.basic', 'gmail.settings.sharing'],
    calendar: ['calendar'],
    forms: ['forms.body', 'forms.body.readonly', 'forms.responses.readonly'],
    slides: ['presentations'],
    tasks: ['tasks'],
    serviceusage: ['service.management'],
};

export const SERVICE_SCOPES = Object.fromEntries(Object.entries(names).map(([service, scopes]) =>
    [service, scopes.map(scope => 'https://www.googleapis.com/auth/' + scope)]));
export const SCOPES = Object.values(SERVICE_SCOPES).flat();
const missingScopes = new WeakMap();
export const getMissingScope = error => missingScopes.get(error);

export function checkServiceScope(client, service) {
    const granted = client?.grantedScopes ?? client?.credentials?.scopes;
    // Older credentials may have no scope record. Google enforces those grants.
    if (!Array.isArray(granted)) return;
    const accepted = SERVICE_SCOPES[service];
    if (accepted.some(scope => granted.includes(scope))) return;
    if (['docs', 'sheets', 'slides', 'forms'].includes(service) && granted.includes(SERVICE_SCOPES.drive[0])) return;
    const command = 'npx google-tools-mcp auth --service ' + service;
    const error = publicError('Google access is missing for ' + service + '. Run ' + command + ' in a terminal.');
    missingScopes.set(error, Object.freeze({ code: 'MISSING_SCOPE', service, command }));
    throw error;
}
