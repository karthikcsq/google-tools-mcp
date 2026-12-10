// Gmail Settings tools — consolidated dispatch tools (issue #31/#32/#33).
// manageGmailSettings/manageSmime/manageFilter replace the former ~34 granular
// account-config tools. Profile/watch stay granular (renamed to camelCase).
import { writeFilter, previewFilter } from './filterOperations.js';
import { z } from 'zod';
import { UserError } from '../../errors.js';
import { getGmailClient } from '../../clients.js';

// ---------------------------------------------------------------------------
// manageGmailSettings — resource/action dispatch over the Gmail settings API.
// Each handler reproduces the exact underlying gmail.users.settings.* call the
// former granular tool made, so this is a surface reshape, not a behavior change.
// ---------------------------------------------------------------------------
const simpleSetting = (name) => ({
    get: (gmail) => gmail.users.settings[`get${name}`]({ userId: 'me' }),
    update: (gmail, payload) => gmail.users.settings[`update${name}`]({ userId: 'me', requestBody: payload }),
});
// gmail.users.settings.<collection>.<method>, addressed by the payload's email field or given the payload as its body.
const byEmail = (collection, method, field) => (gmail, payload) => gmail.users.settings[collection][method]({ userId: 'me', [field]: payload[field] });
const withBody = (collection, method) => (gmail, payload) => gmail.users.settings[collection][method]({ userId: 'me', requestBody: payload });
const listAll = (collection) => (gmail) => gmail.users.settings[collection].list({ userId: 'me' });
const sendAsWrite = (method) => (gmail, payload) => {
    const { sendAsEmail, ...body } = payload;
    return gmail.users.settings.sendAs[method]({ userId: 'me', sendAsEmail, requestBody: body });
};
const SETTINGS_OPS = {
    imap: simpleSetting('Imap'),
    pop: simpleSetting('Pop'),
    vacation: simpleSetting('Vacation'),
    language: simpleSetting('Language'),
    autoForwarding: simpleSetting('AutoForwarding'),
    forwardingAddress: {
        get: byEmail('forwardingAddresses', 'get', 'forwardingEmail'),
        list: listAll('forwardingAddresses'),
        create: withBody('forwardingAddresses', 'create'),
        delete: byEmail('forwardingAddresses', 'delete', 'forwardingEmail'),
    },
    delegate: {
        get: byEmail('delegates', 'get', 'delegateEmail'),
        list: listAll('delegates'),
        create: (gmail, payload) => gmail.users.settings.delegates.create({ userId: 'me', requestBody: { delegateEmail: payload.delegateEmail } }),
        delete: byEmail('delegates', 'delete', 'delegateEmail'),
    },
    sendAs: {
        get: byEmail('sendAs', 'get', 'sendAsEmail'),
        list: listAll('sendAs'),
        create: withBody('sendAs', 'create'),
        patch: sendAsWrite('patch'),
        update: sendAsWrite('update'),
        delete: byEmail('sendAs', 'delete', 'sendAsEmail'),
        verify: byEmail('sendAs', 'verify', 'sendAsEmail'),
    },
};

function validCombosText() {
    return Object.entries(SETTINGS_OPS)
        .map(([resource, actions]) => `  - ${resource}: ${Object.keys(actions).join(', ')}`)
        .join('\n');
}

// Per-operation Zod payload schemas — mirror the exact fields (names, types,
// enums, and required-ness) of the former granular tools' request schemas, so
// a malformed payload (wrong type, invalid enum, missing required field) is
// rejected before it ever reaches the Gmail API instead of only being checked
// for key *presence*. Actions with no entry here (every "get"/"list" that
// takes no identifier) take no payload.
const sendAsProfileFields = {
    displayName: z.string().optional().describe("Name for the 'From:' header"),
    replyToAddress: z.string().optional().describe("Email for 'Reply-To:' header"),
    signature: z.string().optional().describe('Optional HTML signature'),
    isPrimary: z.boolean().optional().describe('Whether this is the primary address'),
    treatAsAlias: z.boolean().optional().describe('Whether Gmail treats this as an alias'),
};
const forwardingEmail = z.object({ forwardingEmail: z.string() });
const delegateEmail = z.object({ delegateEmail: z.string() });
const sendAsEmail = z.object({ sendAsEmail: z.string() });
const sendAsProfile = sendAsEmail.extend(sendAsProfileFields);
const PAYLOAD_SCHEMAS = {
    imap: {
        update: z.object({
            enabled: z.boolean(),
            expungeBehavior: z.enum(['archive', 'trash', 'deleteForever']).optional(),
            maxFolderSize: z.number().optional(),
        }),
    },
    pop: {
        update: z.object({
            accessWindow: z.enum(['disabled', 'allMail', 'fromNowOn']),
            disposition: z.enum(['archive', 'trash', 'leaveInInbox']),
        }),
    },
    vacation: {
        update: z.object({
            enableAutoReply: z.boolean(),
            responseSubject: z.string().optional(),
            responseBodyPlainText: z.string(),
            restrictToContacts: z.boolean().optional(),
            restrictToDomain: z.boolean().optional(),
            startTime: z.string().optional(),
            endTime: z.string().optional(),
        }),
    },
    language: {
        update: z.object({ displayLanguage: z.string() }),
    },
    autoForwarding: {
        update: z.object({
            enabled: z.boolean(),
            emailAddress: z.string(),
            disposition: z.enum(['leaveInInbox', 'archive', 'trash', 'markRead']),
        }),
    },
    forwardingAddress: { get: forwardingEmail, create: forwardingEmail, delete: forwardingEmail },
    delegate: { get: delegateEmail, create: delegateEmail, delete: delegateEmail },
    sendAs: { get: sendAsEmail, delete: sendAsEmail, verify: sendAsEmail, create: sendAsProfile, patch: sendAsProfile, update: sendAsProfile },
};

function formatZodIssues(issues) {
    return issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
}

// Validates+parses payload against the per-resource/action schema above.
// Returns the typed payload on success; throws a UserError naming every
// failing field on failure. Actions with no schema entry take no payload.
function parsePayload(resource, action, payload) {
    const schema = PAYLOAD_SCHEMAS[resource]?.[action];
    if (!schema) return payload ?? {};
    const result = schema.safeParse(payload ?? {});
    if (!result.success) {
        throw new UserError(
            `resource="${resource}" action="${action}" payload validation failed: ${formatZodIssues(result.error.issues)}`
        );
    }
    return result.data;
}

// Mirrors parsePayload's checks as Zod issues (rather than a thrown UserError)
// so they surface directly from parameters.parse()/safeParse(), not only from
// execute(). This is what restores the enum/type guidance a caller building
// the raw MCP request sees, on top of the runtime check in execute() below.
function addPayloadIssues(resource, action, payload, ctx) {
    const resourceOps = SETTINGS_OPS[resource];
    if (!resourceOps || !resourceOps[action]) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Invalid resource/action combination: resource="${resource}" action="${action}".\nValid combinations:\n${validCombosText()}`,
        });
        return;
    }
    const schema = PAYLOAD_SCHEMAS[resource]?.[action];
    if (!schema) return;
    const result = schema.safeParse(payload ?? {});
    if (!result.success) {
        for (const issue of result.error.issues) {
            ctx.addIssue({ ...issue, path: ['payload', ...issue.path] });
        }
    }
}

export function register(server) {
    server.addTool({
        name: 'manageGmailSettings',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Manage Gmail settings by resource and action, with payload fields:\n- imap: get, update {enabled, expungeBehavior?, maxFolderSize?}\n- pop: get, update {accessWindow, disposition}\n- vacation: get, update {enableAutoReply, responseSubject?, responseBodyPlainText, restrictToContacts?, restrictToDomain?, startTime?, endTime?}\n- language: get, update {displayLanguage}\n- autoForwarding: get, update {enabled, emailAddress, disposition}\n- forwardingAddress: list; get, create, delete {forwardingEmail}\n- delegate: list; get, create, delete {delegateEmail}\n- sendAs: list; get, delete, verify {sendAsEmail}; create, patch, update {sendAsEmail, displayName?, replyToAddress?, signature?, isPrimary?, treatAsAlias?}',
        parameters: z.object({
            resource: z.enum(['imap', 'pop', 'vacation', 'language', 'autoForwarding', 'forwardingAddress', 'delegate', 'sendAs']),
            action: z.enum(['get', 'update', 'list', 'create', 'delete', 'patch', 'verify']),
            payload: z.record(z.string(), z.unknown()).optional()
                .describe('Fields per resource/action, listed in the description.'),
        }).superRefine((data, ctx) => addPayloadIssues(data.resource, data.action, data.payload, ctx)),
        execute: async ({ resource, action, payload = {} }) => {
            const resourceOps = SETTINGS_OPS[resource];
            const handler = resourceOps && resourceOps[action];
            if (!handler) {
                throw new UserError(
                    `Invalid resource/action combination: resource="${resource}", action="${action}".\n` +
                    `Valid combinations:\n${validCombosText()}`
                );
            }
            const parsedPayload = parsePayload(resource, action, payload);
            const gmail = await getGmailClient();
            const { data } = await handler(gmail, parsedPayload);
            return JSON.stringify(data || { success: true });
        },
    });

    // --- S/MIME ---
    server.addTool({
        name: 'manageSmime',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Manage S/MIME configs for a send-as address: list, get/delete/setDefault (id), insert (encryptedKeyPassword, pkcs12).',
        parameters: z.object({
            action: z.enum(['list', 'get', 'insert', 'delete', 'setDefault']),
            sendAsEmail: z.string().describe('Send-as address.'),
            id: z.string().optional(),
            encryptedKeyPassword: z.string().optional(),
            pkcs12: z.string().optional().describe('PKCS#12 key and certificate chain.'),
        }),
        execute: async (params) => {
            if (['get', 'delete', 'setDefault'].includes(params.action) && !params.id) {
                throw new UserError(`manageSmime action="${params.action}" requires id.`);
            }
            if (params.action === 'insert' && (!params.encryptedKeyPassword || !params.pkcs12)) {
                throw new UserError('manageSmime action="insert" requires encryptedKeyPassword and pkcs12.');
            }
            const gmail = await getGmailClient();
            const smime = gmail.users.settings.sendAs.smimeInfo;
            const { action, sendAsEmail, id } = params;
            let data;
            switch (action) {
                case 'list':
                    ({ data } = await smime.list({ userId: 'me', sendAsEmail }));
                    break;
                case 'get':
                    ({ data } = await smime.get({ userId: 'me', sendAsEmail, id }));
                    break;
                case 'insert':
                    ({ data } = await smime.insert({
                        userId: 'me',
                        sendAsEmail,
                        requestBody: { sendAsEmail, encryptedKeyPassword: params.encryptedKeyPassword, pkcs12: params.pkcs12 },
                    }));
                    break;
                case 'delete':
                    ({ data } = await smime.delete({ userId: 'me', sendAsEmail, id }));
                    break;
                case 'setDefault':
                    ({ data } = await smime.setDefault({ userId: 'me', sendAsEmail, id }));
                    break;
            }
            return JSON.stringify(data || { success: true });
        },
    });

    // --- Filters ---
    server.addTool({
        name: 'manageFilter',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Manage Gmail filters: create (criteria, filterAction), update/get/delete (id), list, preview (criteria with non-null fields). Filters affect new mail unless applyToExisting (label actions only; zero labels applied if over 20 pages). update keeps omitted fields (null clears; arrays replace) and returns {filter, diff} with a new ID. preview returns {matched, complete, sample} without writing; incomplete counts are lower bounds. preview and backfill reject excludeChats, need single plain tokens for from, to and negatedQuery, and reject quotes or parentheses in subject and query.',
        parameters: z.object({
            action: z.enum(['create', 'update', 'preview', 'delete', 'get', 'list']),
            id: z.string().optional(),
            applyToExisting: z.boolean().optional().describe('Also label matching existing mail (no forwarding).'),
            criteria: z.object({
                from: z.string().nullish(),
                to: z.string().nullish(),
                subject: z.string().nullish(),
                query: z.string().nullish(),
                negatedQuery: z.string().nullish(),
                hasAttachment: z.boolean().nullish(),
                excludeChats: z.boolean().nullish(),
                size: z.number().nullish().describe('Bytes.'),
                sizeComparison: z.enum(['smaller', 'larger']).nullish(),
            }).strict().optional(),
            filterAction: z.object({
                addLabelIds: z.array(z.string()).nullish(),
                removeLabelIds: z.array(z.string()).nullish(),
                forward: z.string().nullish(),
            }).strict().optional(),
        }),
        execute: async (params, { log } = {}) => {
            if (params.action === 'preview' && (!params.criteria || Object.values(params.criteria).includes(null))) {
                throw new UserError('preview requires criteria with non-null fields.');
            }
            if (params.action === 'create' && (!params.criteria || !params.filterAction)) {
                throw new UserError('manageFilter action="create" requires criteria and filterAction.');
            }
            if (params.action === 'create' && new Set(params.filterAction.addLabelIds?.filter(id => id.startsWith('Label_'))).size > 1) {
                throw new UserError('Gmail allows one user label per filter. Supply at most one user label in addLabelIds.');
            }
            if (['get', 'delete', 'update'].includes(params.action) && !params.id) {
                throw new UserError(`manageFilter action="${params.action}" requires id.`);
            }
            const gmail = await getGmailClient();
            const filters = gmail.users.settings.filters;
            let data;
            switch (params.action) {
                case 'create':
                case 'update':
                    data = await writeFilter(gmail, params, log);
                    break;
                case 'preview':
                    data = await previewFilter(gmail.users.messages, params.criteria);
                    break;
                case 'delete':
                    ({ data } = await filters.delete({ userId: 'me', id: params.id }));
                    break;
                case 'get':
                    ({ data } = await filters.get({ userId: 'me', id: params.id }));
                    break;
                case 'list':
                    ({ data } = await filters.list({ userId: 'me' }));
                    break;
            }
            return JSON.stringify(data || { success: true });
        },
    });

    // --- Profile & Watch (kept granular, renamed to camelCase) ---
    server.addTool({
        name: 'getProfile',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: "Get the user's Gmail profile.",
        parameters: z.object({}),
        execute: async () => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.getProfile({ userId: 'me' });
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'watchMailbox',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Push mailbox changes to a Cloud Pub/Sub topic.',
        parameters: z.object({
            topicName: z.string(),
            labelIds: z.array(z.string()).optional(),
            labelFilterAction: z.enum(['include', 'exclude']).optional(),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.watch({ userId: 'me', requestBody: params });
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'stopMailWatch',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: 'Stop mailbox push notifications.',
        parameters: z.object({}),
        execute: async () => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.stop({ userId: 'me' });
            return JSON.stringify(data || { success: true });
        },
    });
}
