// Legacy alias layer (issue #31/#32/#33).
//
// Registers the pre-consolidation snake_case tool names as thin, working aliases
// so existing agents/configs can still call them after the camelCase + dispatch
// reshape. Each alias forwards to its new implementation:
//   - Pure renames (e.g. list_messages -> listMessages) forward unchanged.
//   - Consolidated tools (e.g. get_imap -> manageGmailSettings resource=imap
//     action=get) wrap the old parameters into the new dispatch shape.
//
// Opt-in, OFF by default: the entire point of issues #31/#33 is shrinking the
// tool surface loaded into every turn. Registering these 72 aliases by default
// would add them back on top of the new camelCase + dispatch tools, growing the
// default surface instead of shrinking it. Set
// GOOGLE_MCP_ENABLE_LEGACY_ALIASES=true to register them for callers that still
// depend on the old snake_case names.
import { z } from 'zod';
import { logger } from '../logger.js';

export const ENABLE_LEGACY_ALIASES_ENV = 'GOOGLE_MCP_ENABLE_LEGACY_ALIASES';

export function legacyAliasesEnabled() {
    return process.env[ENABLE_LEGACY_ALIASES_ENV] === 'true';
}

// ---------------------------------------------------------------------------
// Pure renames: old snake_case name -> new camelCase name.
// These aliases reuse the target tool's parameters and execute verbatim.
// ---------------------------------------------------------------------------
export const PURE_RENAMES = {
    // Gmail messages
    send_message: 'sendMessage',
    reply_message: 'replyMessage',
    forward_message: 'forwardMessage',
    get_message: 'getMessage',
    list_messages: 'listMessages',
    modify_message: 'modifyMessage',
    delete_message: 'deleteMessage',
    trash_message: 'trashMessage',
    batch_get_messages: 'batchGetMessages',
    get_attachment: 'getAttachment',
    // Gmail drafts
    create_draft: 'createDraft',
    update_draft: 'updateDraft',
    delete_draft: 'deleteDraft',
    get_draft: 'getDraft',
    list_drafts: 'listDrafts',
    send_draft: 'sendDraft',
    // Gmail threads
    get_thread: 'getThread',
    list_threads: 'listThreads',
    batch_get_threads: 'batchGetThreads',
    modify_thread: 'modifyThread',
    delete_thread: 'deleteThread',
    trash_thread: 'trashThread',
    // Gmail profile & watch
    get_profile: 'getProfile',
    watch_mailbox: 'watchMailbox',
    stop_mail_watch: 'stopMailWatch',
    // Calendar
    list_calendars: 'listCalendars',
    get_events: 'getEvents',
    manage_event: 'manageEvent',
    get_busy: 'getBusy',
    get_free: 'getFree',
    move_event: 'moveEvent',
    list_recurring_event_instances: 'listRecurringEventInstances',
    manage_calendar: 'manageCalendar',
};

// ---------------------------------------------------------------------------
// Reusable zod pieces for consolidated-alias parameters (preserve the original
// granular schemas so deprecated callers keep their typed inputs).
// ---------------------------------------------------------------------------
const empty = z.object({});
const sendAsBody = z.object({
    sendAsEmail: z.string().describe("Email address for the 'From:' header"),
    displayName: z.string().optional().describe("Name for the 'From:' header"),
    replyToAddress: z.string().optional().describe("Email for 'Reply-To:' header"),
    signature: z.string().optional().describe('Optional HTML signature'),
    isPrimary: z.boolean().optional().describe('Whether this is the primary address'),
    treatAsAlias: z.boolean().optional().describe('Whether Gmail treats this as an alias'),
});
const labelBody = {
    name: z.string().describe('The display name of the label'),
    messageListVisibility: z.enum(['show', 'hide']).optional(),
    labelListVisibility: z.enum(['labelShow', 'labelShowIfUnread', 'labelHide']).optional(),
    color: z.object({
        textColor: z.string(),
        backgroundColor: z.string(),
    }).optional(),
};
const filterCriteria = z.object({
    from: z.string().optional(),
    to: z.string().optional(),
    subject: z.string().optional(),
    query: z.string().optional(),
    negatedQuery: z.string().optional(),
    hasAttachment: z.boolean().optional(),
    excludeChats: z.boolean().optional(),
    size: z.number().optional(),
    sizeComparison: z.enum(['smaller', 'larger']).optional(),
}).describe('Filter criteria');
const filterActionObj = z.object({
    addLabelIds: z.array(z.string()).optional(),
    removeLabelIds: z.array(z.string()).optional(),
    forward: z.string().optional(),
}).describe('Actions on matching messages');

// ---------------------------------------------------------------------------
// Consolidated aliases: old name -> { target dispatch tool, original schema,
// description, and a mapParams that reshapes old args into the dispatch shape }.
// ---------------------------------------------------------------------------
const setting = (resource, action, description, parameters = empty) => ({
    target: 'manageGmailSettings',
    parameters,
    mapParams: parameters === empty ? () => ({ resource, action }) : (args) => ({ resource, action, payload: args }),
    description,
});
// A one-field alias whose field is forwarded alone as the dispatch payload.
const settingField = (resource, action, field, fieldDescription, description) => ({
    target: 'manageGmailSettings',
    parameters: z.object({ [field]: z.string().describe(fieldDescription) }),
    mapParams: (a) => ({ resource, action, payload: { [field]: a[field] } }),
    description,
});
const smimeId = { id: z.string().describe('The S/MIME config ID') };
const smime = (action, fields, description) => ({
    target: 'manageSmime',
    parameters: z.object({ sendAsEmail: z.string().describe('Send-as address.'), ...fields }),
    mapParams: (a) => ({ action, sendAsEmail: a.sendAsEmail, ...Object.fromEntries(Object.keys(fields).map(key => [key, a[key]])) }),
    description,
});
const byId = (target, action, idDescription, description) => ({
    target,
    parameters: z.object({ id: z.string().describe(idDescription) }),
    mapParams: (a) => ({ action, id: a.id }),
    description,
});
const listAll = (target, description) => ({ target, parameters: empty, mapParams: () => ({ action: 'list' }), description });

export const CONSOLIDATED_ALIASES = {
    // --- Core settings -> manageGmailSettings ---
    get_auto_forwarding: setting('autoForwarding', 'get', 'Gets auto-forwarding settings'),
    update_auto_forwarding: setting('autoForwarding', 'update', 'Updates automatic forwarding settings', z.object({
        enabled: z.boolean().describe('Whether all incoming mail is automatically forwarded'),
        emailAddress: z.string().describe('Email address to forward to'),
        disposition: z.enum(['leaveInInbox', 'archive', 'trash', 'markRead']).describe('What to do with forwarded messages'),
    })),
    get_imap: setting('imap', 'get', 'Gets IMAP settings'),
    update_imap: setting('imap', 'update', 'Updates IMAP settings', z.object({
        enabled: z.boolean().describe('Whether IMAP is enabled'),
        expungeBehavior: z.enum(['archive', 'trash', 'deleteForever']).optional().describe('Action on deleted+expunged messages'),
        maxFolderSize: z.number().optional().describe('Max messages accessible through IMAP'),
    })),
    get_language: setting('language', 'get', 'Gets language settings'),
    update_language: setting('language', 'update', 'Updates language settings', z.object({
        displayLanguage: z.string().describe('Language to display Gmail in (RFC 3066 Language Tag)'),
    })),
    get_pop: setting('pop', 'get', 'Gets POP settings'),
    update_pop: setting('pop', 'update', 'Updates POP settings', z.object({
        accessWindow: z.enum(['disabled', 'allMail', 'fromNowOn']).describe('Range of messages accessible via POP'),
        disposition: z.enum(['archive', 'trash', 'leaveInInbox']).describe('Action after POP fetch'),
    })),
    get_vacation: setting('vacation', 'get', 'Get vacation responder settings'),
    update_vacation: setting('vacation', 'update', 'Update vacation responder settings', z.object({
        enableAutoReply: z.boolean().describe('Whether the vacation responder is enabled'),
        responseSubject: z.string().optional().describe('Subject line for auto-reply'),
        responseBodyPlainText: z.string().describe('Response body in plain text'),
        restrictToContacts: z.boolean().optional().describe('Only send to contacts'),
        restrictToDomain: z.boolean().optional().describe('Only send to same domain'),
        startTime: z.string().optional().describe('Start time (epoch ms)'),
        endTime: z.string().optional().describe('End time (epoch ms)'),
    })),

    // --- Delegates -> manageGmailSettings resource=delegate ---
    add_delegate: settingField('delegate', 'create', 'delegateEmail', 'Email address of delegate to add', 'Adds a delegate to the specified account'),
    remove_delegate: settingField('delegate', 'delete', 'delegateEmail', 'Email address of delegate to remove', 'Removes the specified delegate'),
    get_delegate: settingField('delegate', 'get', 'delegateEmail', 'The email address of the delegate', 'Gets the specified delegate'),
    list_delegates: setting('delegate', 'list', 'Lists the delegates for the specified account'),

    // --- Forwarding addresses -> manageGmailSettings resource=forwardingAddress ---
    create_forwarding_address: settingField('forwardingAddress', 'create', 'forwardingEmail', 'An email address to forward messages to', 'Creates a forwarding address'),
    delete_forwarding_address: settingField('forwardingAddress', 'delete', 'forwardingEmail', 'The forwarding address to delete', 'Deletes the specified forwarding address'),
    get_forwarding_address: settingField('forwardingAddress', 'get', 'forwardingEmail', 'The forwarding address to retrieve', 'Gets the specified forwarding address'),
    list_forwarding_addresses: setting('forwardingAddress', 'list', 'Lists the forwarding addresses for the specified account'),

    // --- Send-as -> manageGmailSettings resource=sendAs ---
    create_send_as: setting('sendAs', 'create', 'Creates a custom send-as alias', sendAsBody),
    delete_send_as: settingField('sendAs', 'delete', 'sendAsEmail', 'The send-as alias to delete', 'Deletes the specified send-as alias'),
    get_send_as: settingField('sendAs', 'get', 'sendAsEmail', 'The send-as alias to retrieve', 'Gets the specified send-as alias'),
    list_send_as: setting('sendAs', 'list', 'Lists the send-as aliases for the specified account'),
    patch_send_as: setting('sendAs', 'patch', 'Patches the specified send-as alias', sendAsBody),
    update_send_as: setting('sendAs', 'update', 'Updates a send-as alias', sendAsBody),
    verify_send_as: settingField('sendAs', 'verify', 'sendAsEmail', 'The send-as alias to verify', 'Sends a verification email to the specified send-as alias'),

    // --- S/MIME -> manageSmime ---
    delete_smime_info: smime('delete', smimeId, 'Deletes the specified S/MIME config for a send-as alias'),
    get_smime_info: smime('get', smimeId, 'Gets the specified S/MIME config for a send-as alias'),
    insert_smime_info: smime('insert', {
        encryptedKeyPassword: z.string().describe('Encrypted key password'),
        pkcs12: z.string().describe('PKCS#12 format key pair and certificate chain'),
    }, 'Insert (upload) S/MIME config for a send-as alias'),
    list_smime_info: smime('list', {}, 'Lists S/MIME configs for a send-as alias'),
    set_default_smime_info: smime('setDefault', smimeId, 'Sets the default S/MIME config for a send-as alias'),

    // --- Filters -> manageFilter ---
    create_filter: {
        target: 'manageFilter',
        parameters: z.object({ criteria: filterCriteria, action: filterActionObj }),
        mapParams: (a) => ({ action: 'create', criteria: a.criteria, filterAction: a.action }),
        description: 'Creates a filter',
    },
    delete_filter: byId('manageFilter', 'delete', 'The ID of the filter to delete', 'Deletes a filter'),
    get_filter: byId('manageFilter', 'get', 'The ID of the filter to retrieve', 'Gets a filter'),
    list_filters: listAll('manageFilter', 'Lists the message filters of a Gmail user'),

    // --- Labels -> manageLabel ---
    create_label: {
        target: 'manageLabel',
        parameters: z.object(labelBody),
        mapParams: (a) => ({ action: 'create', ...a }),
        description: 'Create a new label',
    },
    delete_label: byId('manageLabel', 'delete', 'The ID of the label to delete', 'Delete a label'),
    get_label: byId('manageLabel', 'get', 'The ID of the label to retrieve', 'Get a specific label by ID'),
    list_labels: listAll('manageLabel', "List all labels in the user's mailbox"),
    patch_label: {
        target: 'manageLabel',
        parameters: z.object({
            id: z.string().describe('The ID of the label to patch'),
            name: z.string().optional().describe('The display name of the label'),
            messageListVisibility: z.enum(['show', 'hide']).optional().describe('Visibility of messages with this label'),
            labelListVisibility: z.enum(['labelShow', 'labelShowIfUnread', 'labelHide']).optional(),
            color: z.object({
                textColor: z.string(),
                backgroundColor: z.string(),
            }).optional(),
        }),
        mapParams: (a) => ({ action: 'patch', ...a }),
        description: 'Patch an existing label (partial update)',
    },
};

// ---------------------------------------------------------------------------
// Register all legacy aliases on `server`. `registeredTools` is a Map of
// name -> toolDef for the already-registered new tools (used to look up the
// target's execute/parameters). No-op if aliases are disabled via env var.
// ---------------------------------------------------------------------------
function legacyActionAnnotations(action) {
    if (action === 'get' || action === 'list') return { readOnlyHint: true, openWorldHint: true };
    return {
        readOnlyHint: false,
        destructiveHint: !['create', 'insert', 'verify'].includes(action),
        idempotentHint: ['setDefault', 'patch', 'update'].includes(action),
        openWorldHint: true,
    };
}

export function registerLegacyAliases(server, registeredTools, excludedTargets) {
    if (!legacyAliasesEnabled()) {
        logger.info("Legacy snake_case tool aliases are opt-in — set", `${ENABLE_LEGACY_ALIASES_ENV}=true to register them.`);
        return 0;
    }
    let count = 0;

    for (const [alias, targetName] of Object.entries(PURE_RENAMES)) {
        if (excludedTargets?.has(targetName)) continue;
        const target = registeredTools.get(targetName);
        if (!target) {
            logger.warn("Legacy alias \"", `${alias}" skipped: target "${targetName}" not registered.`);
            continue;
        }
        server.addTool({
            name: alias,
            description: `[Deprecated alias of ${targetName}] ${target.description}`,
            annotations: target.annotations,
            parameters: target.parameters,
            execute: (args, ctx) => target.execute(args, ctx),
        });
        count++;
    }

    for (const [alias, spec] of Object.entries(CONSOLIDATED_ALIASES)) {
        if (excludedTargets?.has(spec.target)) continue;
        const target = registeredTools.get(spec.target);
        if (!target) {
            logger.warn("Legacy alias \"", `${alias}" skipped: target "${spec.target}" not registered.`);
            continue;
        }
        server.addTool({
            name: alias,
            description: `[Deprecated alias of ${spec.target}] ${spec.description}. Dispatches to ${spec.target}.`,
            annotations: legacyActionAnnotations(spec.mapParams({}).action),
            parameters: spec.parameters,
            execute: (args, ctx) => target.execute(spec.mapParams(args), ctx),
        });
        count++;
    }

    logger.info("Registered", `${count} legacy tool aliases (${ENABLE_LEGACY_ALIASES_ENV}=true).`);
    return count;
}
