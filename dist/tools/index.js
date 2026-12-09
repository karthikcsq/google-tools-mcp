import { methodScopes } from '../googleMethodScopes.js';
import { getMissingScope, SERVICE_SCOPES, SCOPES } from '../authScopes.js';
import { z } from 'zod';
import * as fs from 'fs/promises';
import * as path from 'path';
import { fileURLToPath } from 'url';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { openBrowser, runArgv } from '../shellSafe.js';
import { getConfigDir, getLoadedConfigFiles, getConfigWarnings } from '../config.js';
import { getLogFilePath, getStructuredLogFilePath, logger, readRecentToolCalls } from '../logger.js';
import { classifyUpstreamError, describeGoogleFailure, findErrorCause, getPublicErrorMessage, publicError } from '../errors.js';
import { legacyAliasesEnabled, registerLegacyAliases } from './legacyAliases.js';

export function contactsScopeStatus(grantedScopes) {
    if (!Array.isArray(grantedScopes)) return 'optional';
    return methodScopes.contacts['people.get'].some(scope => grantedScopes.includes(scope)) ? 'configured' : 'no_scope';
}

function publicActivity(record) {
    return {
        tool: record.tool,
        reqId: record.reqId,
        errCode: record.errCode,
        errMsg: record.outcome === 'ok' ? null : record.errMsg,
        ...(Number.isInteger(record.errStatus) && { status: record.errStatus }),
        ...(typeof record.retryable === 'boolean' && { retryable: record.retryable }),
    };
}

const REPO = 'karthikcsq/google-tools-mcp';

// feedback's review step and its publish step are two independent tool calls
// with no protocol-level session binding them together. Without server-side
// state, a caller could review one draft (e.g. diagnostics off) and then
// publish a second, unreviewed call's title/description/diagnostics -- the
// publish call would just recompute `body` fresh and trust confirmPublicPost
// on its own (finding 13). So the review step stores the exact reviewed
// title/body/label in memory keyed by a random draftId, and the publish step
// is required to name that draftId and always publishes the stored content,
// never anything recomputed from the publish call's own arguments. Entries
// expire so an abandoned review can't be replayed indefinitely.
const FEEDBACK_DRAFT_TTL_MS = 15 * 60 * 1000;
const feedbackDrafts = new Map();

function pruneFeedbackDrafts(now = Date.now()) {
    for (const [id, draft] of feedbackDrafts) {
        if (now - draft.createdAt > FEEDBACK_DRAFT_TTL_MS) feedbackDrafts.delete(id);
    }
}

// The issue title is caller-supplied MCP tool input. It is never rendered into
// a shell command string: every `gh` invocation below is an argv array handed
// to runArgv(), so `$(...)`, backticks, `;`, `&`, and quotes are inert bytes in
// a single argv element rather than shell syntax. (Issue #114.)
export async function tryGhCli(title, body, label, { run = runArgv } = {}) {
    // Probe for gh CLI
    try {
        await run(['gh', '--version']);
    } catch {
        return { ok: false, reason: 'gh CLI not installed' };
    }
    // Probe for auth
    try {
        await run(['gh', 'auth', 'status']);
    } catch {
        return { ok: false, reason: 'gh CLI not authenticated (run: gh auth login)' };
    }
    // The body still goes through a temp file: it is multiline markdown, which
    // no argv-length limit or console encoding handles reliably.
    const tmpFile = path.join(os.tmpdir(), `gtm-feedback-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
    try {
        await fs.writeFile(tmpFile, body, 'utf8');
        const stdout = await run([
            'gh', 'issue', 'create',
            '--repo', REPO,
            '--title', String(title),
            '--label', String(label),
            '--body-file', tmpFile,
        ], { maxBuffer: 10 * 1024 * 1024 });
        const issueUrl = String(stdout).trim().split('\n').pop();
        return { ok: true, issueUrl };
    } catch (err) {
        const reason = err?.code === 'ENOENT' ? 'gh CLI not installed'
            : err?.code === 4 || /gh auth login|not logged (?:in|into)|authentication required/i.test(String(err?.stderr ?? ''))
                ? 'gh CLI not authenticated' : 'gh CLI failed';
        return { ok: false, reason };
    } finally {
        try { await fs.unlink(tmpFile); } catch {}
    }
}

// The fallback URL embeds the same caller-supplied title and description. Even
// though URLSearchParams percent-encodes them, the opener is argv-based so no
// shell (or cmd.exe `%VAR%` expansion) ever sees the value.
export { openBrowser } from '../shellSafe.js';

// ---------------------------------------------------------------------------
// Wrap server.addTool so every tool's execute() auto-retries on invalid_grant
// and appends a troubleshoot/feedback hint to errors.
// ---------------------------------------------------------------------------
const ERROR_HINT =
    '\n\nIf this error is unexpected or unclear, you can:\n' +
    '  • Call the `troubleshoot` tool to run a health check (auth, API connectivity, recent logs).\n' +
    '  • Call the `feedback` tool to file a bug report with optional reviewed diagnostics.';

// Tools that should NOT have the hint appended (would be circular/noisy).
const HINT_EXCLUDED_TOOLS = new Set(['troubleshoot', 'feedback', 'help', 'logout']);

// Retrying an API call after its response was lost can duplicate a write. Keep
// the automatic retry surface deliberately small and explicit until tool
// metadata can declare operation semantics. Action-based tools are included
// only for their listed read actions.
export const RETRY_SAFE_READ_TOOL_NAMES = new Set([
    'readDocument', 'findText', 'listTabs', 'listHeadings', 'getFormatting', 'getComment', 'listComments',
    'listDriveFiles', 'searchDocuments', 'getFileInfo', 'listFolderContents', 'getFolderInfo',
    'listSharedDrives', 'listSharedWithMe', 'getFilePath', 'listPermissions',
    'listRevisions', 'getRevision', 'readFile', 'readDriveFile', 'searchFileContents',
    'readSpreadsheet', 'getSpreadsheetInfo', 'getTable', 'listTables', 'readCellFormat',
    'getMessage', 'listMessages', 'batchGetMessages', 'getAttachment', 'getThread', 'listThreads',
    'batchGetThreads', 'getDraft', 'listDrafts', 'getProfile', 'getEvents', 'getFree', 'getBusy',
    'get_form', 'get_form_response', 'list_form_responses', 'listRecurringEventInstances', 'listCalendars', 'listTaskLists', 'listTasks', 'getPresentation',
    'getSpeakerNotes', 'exportSlideThumbnail', 'mapsDirections', 'mapsGeocode', 'mapsPlaceDetails',
    'mapsReverseGeocode', 'mapsSearchNearby', 'mapsSearchPlaces',
]);

// Downloads can leave a partial local destination when their stream fails.
// They are reads from Google, but cannot safely replay the whole tool call.
const LOCAL_OUTPUT_TOOL_NAMES = new Set(['downloadFile']);

const RETRY_SAFE_READ_ACTIONS = Object.freeze({
    manageGmailSettings: new Set(['get', 'list']),
    manageSmime: new Set(['get', 'list']),
    manageFilter: new Set(['get', 'list']),
    manageLabel: new Set(['get', 'list']),
    manageCalendar: new Set(['get', 'list']),
});
const RETRY_BACKOFF_MS = Object.freeze([100, 200]);
const MAX_RETRY_DELAY_MS = 10_000;

export function isRetrySafeReadTool(toolName, args = {}) {
    if (RETRY_SAFE_READ_TOOL_NAMES.has(toolName)) return true;
    const actions = RETRY_SAFE_READ_ACTIONS[toolName];
    return Boolean(actions && actions.has(args?.action));
}

export function hasUncertainLocalOutput(toolName) {
    return LOCAL_OUTPUT_TOOL_NAMES.has(toolName);
}

export function retryAfterDelayMs(error, now = Date.now) {
    let value;
    findErrorCause(error, (candidate) => {
        const headers = candidate?.response?.headers;
        if (typeof headers?.get === 'function') value = headers.get('retry-after');
        else if (headers && typeof headers === 'object') value = headers['retry-after'] ?? headers['Retry-After'];
        return typeof value === 'string' && value.length > 0;
    });
    if (typeof value !== 'string') return null;
    if (/^\d+$/.test(value)) return Number(value) * 1000;
    const retryAt = Date.parse(value);
    if (Number.isNaN(retryAt)) return null;
    return Math.max(0, retryAt - now());
}

function retryDelayMs(error, baseDelay, { random, now }) {
    const serverDelay = retryAfterDelayMs(error, now);
    if (serverDelay !== null) return serverDelay;
    // Keep the retry window bounded while spreading concurrent read clients so
    // they do not immediately create the next rate-limit spike together.
    const sample = Number(random());
    const jitter = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 1) : 0.5;
    return Math.round(baseDelay * (0.75 + (jitter * 0.5)));
}

export async function executeRetrySafeTool(toolName, args, execute, {
    wait = (delay) => new Promise(resolve => setTimeout(resolve, delay)),
    random = Math.random,
    now = () => Date.now(),
} = {}) {
    const { withAuthRetry } = await import('../clients.js');
    try {
        return await withAuthRetry(execute);
    } catch (error) {
        // Auth recovery is safe for every tool because Google rejected the
        // request before the API operation ran. Transport retries are different:
        // a missing response cannot prove whether a mutation landed, so only the
        // explicit read set above receives two bounded exponential retries.
        if (!isRetrySafeReadTool(toolName, args) || !classifyUpstreamError(error)?.retryable) throw error;
        let lastError = error;
        let remaining = MAX_RETRY_DELAY_MS;
        for (const baseDelay of RETRY_BACKOFF_MS) {
            const delay = retryDelayMs(lastError, baseDelay, { random, now });
            if (delay > remaining) throw lastError;
            remaining -= delay;
            await wait(delay);
            try {
                return await withAuthRetry(execute);
            } catch (retryError) {
                lastError = retryError;
                if (!classifyUpstreamError(retryError)?.retryable) throw retryError;
            }
        }
        throw lastError;
    }
}

function appendHintToError(error, toolName) {
    if (getMissingScope(error) || HINT_EXCLUDED_TOOLS.has(toolName)) return error;
    if (!error) return error;
    // Avoid double-appending if something else (or a retry) already added it.
    const publicMessage = getPublicErrorMessage(error);
    const existingMsg = publicMessage ?? (error.message || '');
    if (existingMsg.includes('`troubleshoot` tool')) return error;
    // Public errors are immutable by design. Preserve their explicit caller-safe
    // status while adding the established troubleshooting guidance.
    if (publicMessage !== undefined) return publicError(existingMsg + ERROR_HINT, error);
    try {
        error.message = existingMsg + ERROR_HINT;
    } catch {
        // Some error types have non-writable message; fall back to a new error.
        const wrapped = new Error(existingMsg + ERROR_HINT);
        wrapped.cause = error;
        return wrapped;
    }
    return error;
}

// --- Category registry ---
export const CATEGORIES = {
    files: {
        async loader(server) {
            const { registerDriveTools } = await import('./drive/index.js');
            const { registerExtrasTools } = await import('./extras/index.js');
            registerDriveTools(server);
            registerExtrasTools(server);
        },
    },
    documents: {
        async loader(server) {
            const { registerDocsTools } = await import('./docs/index.js');
            const { registerUtilsTools } = await import('./utils/index.js');
            registerDocsTools(server);
            registerUtilsTools(server);
        },
    },
    spreadsheets: {
        async loader(server) {
            const { registerSheetsTools } = await import('./sheets/index.js');
            registerSheetsTools(server);
        },
    },
    email: {
        async loader(server) {
            const { register: registerMessages } = await import('./gmail/messages.js');
            const { register: registerDrafts } = await import('./gmail/drafts.js');
            registerMessages(server);
            registerDrafts(server);
        },
    },
    email_threads: {
        async loader(server) {
            const { register } = await import('./gmail/threads.js');
            register(server);
        },
    },
    email_labels: {
        async loader(server) {
            const { register } = await import('./gmail/labels.js');
            register(server);
        },
    },
    email_settings: {
        async loader(server) {
            const { register } = await import('./gmail/settings.js');
            register(server);
        },
    },
    contacts: {
        async loader(server) {
            const { register } = await import('./contacts/index.js');
            register(server);
        },
    },
    calendar: {
        async loader(server) {
            const { registerCalendarTools } = await import('./calendar/index.js');
            registerCalendarTools(server);
        },
    },
    forms: {
        async loader(server) {
            const { registerFormsTools } = await import('./forms/index.js');
            registerFormsTools(server);
        },
    },
    slides: {
        async loader(server) {
            const { registerSlidesTools } = await import('./slides/index.js');
            registerSlidesTools(server);
        },
    },
    tasks: {
        async loader(server) {
            const { registerTasksTools } = await import('./tasks/index.js');
            registerTasksTools(server);
        },
    },
    maps: {
        async loader(server) {
            const { registerMapsTools } = await import('./maps/index.js');
            registerMapsTools(server);
        },
    },
};

// GOOGLE_MCP_TOOLS narrows the published catalog so a client that only needs a
// few services does not load every schema into context. Each entry is a
// category above or a service name; gmail spans all four email categories.
export const TOOLS_ENV = 'GOOGLE_MCP_TOOLS';
const SERVICE_CATEGORIES = {
    drive: ['files'],
    docs: ['documents'],
    sheets: ['spreadsheets'],
    gmail: ['email', 'email_threads', 'email_labels', 'email_settings'],
};

export function selectCategories(value = process.env[TOOLS_ENV]) {
    if (!value?.trim()) return CATEGORIES;
    const selected = {};
    const unknown = [];
    for (const entry of value.split(',')) {
        const name = entry.trim().toLowerCase();
        if (!name) continue;
        const names = Object.hasOwn(SERVICE_CATEGORIES, name) ? SERVICE_CATEGORIES[name]
            : Object.hasOwn(CATEGORIES, name) ? [name] : null;
        if (!names) unknown.push(name);
        else for (const category of names) selected[category] = CATEGORIES[category];
    }
    if (unknown.length) logger.warn('GOOGLE_MCP_TOOLS ignored unknown names:', unknown.join(', '));
    if (Object.keys(selected).length === 0) {
        logger.warn('GOOGLE_MCP_TOOLS matched no category;', 'loading every category.');
        return CATEGORIES;
    }
    return selected;
}

// ---------------------------------------------------------------------------
// Public: register all tools eagerly, plus the logout utility.
// ---------------------------------------------------------------------------
export async function registerAllTools(destination, { lazy = false } = {}) {
    const categories = selectCategories();
    // Aliases forward to the original handler. Only the definition handed to
    // the transport gets retry and error handling, exactly once per call.
    const registeredTools = new Map();
    const server = {
        addTool(definition) {
            const hints = definition.annotations;
            if (typeof hints?.readOnlyHint !== 'boolean' || typeof hints.openWorldHint !== 'boolean'
                || (!hints.readOnlyHint && (typeof hints.destructiveHint !== 'boolean' || typeof hints.idempotentHint !== 'boolean'))) {
                throw new Error(`Missing tool annotations for ${definition.name}`);
            }
            registeredTools.set(definition.name, definition);
            return destination.addTool({
                ...definition,
                async execute(...args) {
                    try {
                        return await executeRetrySafeTool(definition.name, args[0], () => definition.execute.apply(this, args));
                    } catch (error) {
                        throw appendHintToError(error, definition.name);
                    }
                },
            });
        },
    };

    if (lazy) {
        const { registerCatalog } = await import('./catalog.js');
        registerCatalog(server, categories);
    } else {
        const started = performance.now();
        for (const { loader } of Object.values(categories)) {
            await loader(server);
        }
        logger.info("Loaded", `${Object.keys(categories).length} categories in ${Math.round(performance.now() - started)}ms.`);
    }

    // Register backward-compatible snake_case aliases for the renamed/consolidated
    // tools. Opt-in: set GOOGLE_MCP_ENABLE_LEGACY_ALIASES=true to register them.
    let excludedTargets;
    if (categories !== CATEGORIES && legacyAliasesEnabled()) {
        const { getExcludedToolNames } = await import('./catalog.js');
        excludedTargets = getExcludedToolNames(categories);
    }
    registerLegacyAliases(server, registeredTools, excludedTargets);

    // --- Help tool (always available) ---
    server.addTool({
        name: 'help',
        annotations: { readOnlyHint: true, openWorldHint: false },
        description:
            'Show documentation for google-tools-mcp: setup instructions, available tool categories, environment variables, and troubleshooting. ' +
            'Call this when you need guidance on how to use the Google Workspace tools. ' +
            'Also available: `troubleshoot` (run health check when tools fail) and `feedback` (submit bug reports/feature requests with optional reviewed diagnostics). ' +
            "Pass tool='<toolName>' to get that one tool's description and full JSON Schema instead of the whole manual.",
        parameters: z.object({
            tool: z
                .string()
                .optional()
                .describe("Name of a single tool. Returns its description and JSON Schema for arguments, which is far cheaper than the full manual. Use listTools=true to see valid names."),
            listTools: z
                .boolean()
                .optional()
                .describe('Return just the list of registered tool names, one per line.'),
        }),
        // A live agent burned its first attempt on formatCells because the only
        // discovery paths were a bare name list and a 40,000-character README
        // dump, neither of which states a tool's argument shape. It guessed the
        // underlying Google API shape, which this server does not take. Schemas
        // are the thing an agent actually needs, so hand them over directly.
        execute: async (args = {}) => {
            if (args.listTools) {
                return [...registeredTools.keys()].sort().join('\n');
            }
            if (args.tool) {
                const found = registeredTools.get(args.tool);
                if (!found) {
                    const names = [...registeredTools.keys()].sort();
                    const near = names.filter((n) => n.toLowerCase().includes(args.tool.toLowerCase())).slice(0, 10);
                    throw publicError(`No tool named "${args.tool}". `
                        + (near.length ? `Did you mean: ${near.join(', ')}? ` : '')
                        + `Call help with listTools=true for all ${names.length} names.`);
                }
                const { compactInputSchema } = await import('./catalog.js');
                let schema;
                try {
                    // `io: 'input'` and this target are what the SDK uses when it
                    // renders tools/list (Standard Schema `~standard.jsonSchema
                    // .input({target})` in @modelcontextprotocol/server). Zod's
                    // default is `io: 'output'`, which describes the value AFTER
                    // parsing: every `.optional().default(x)` field is present
                    // by then, so it is listed as `required`. That turned help
                    // into a liar for 50 of the 160 tools; readDocument, for
                    // one, claimed all seven of its optional fields were
                    // mandatory while tools/list said only documentId was.
                    schema = found.parameters
                        ? compactInputSchema(found.parameters['~standard'].jsonSchema.input({ target: 'draft-2020-12' }))
                        : null;
                } catch {
                    // A schema that cannot be serialized must not take help down;
                    // the description alone is still worth returning.
                    schema = null;
                }
                return JSON.stringify({
                    name: found.name,
                    description: found.description ?? null,
                    inputSchema: schema,
                    ...(schema ? {} : { note: 'This tool\'s schema could not be serialized. Rely on the description.' }),
                });
            }
            const __dirname = path.dirname(fileURLToPath(import.meta.url));
            const readmePath = path.resolve(__dirname, '..', '..', 'README.md');
            const diagnosticsSection = '\n\n## Diagnostics & Feedback\n\n' +
                '- **`troubleshoot`** — Run a health check when tools fail (checks auth, API connectivity, config, recent logs).\n' +
                '- **`feedback`** — Submit a bug report or feature request with diagnostics only after explicit opt-in and review.\n' +
                '- **`help`** — Show this documentation.\n';
            try {
                const readme = await fs.readFile(readmePath, 'utf-8');
                return readme + diagnosticsSection;
            } catch {
                return 'README not found. Visit https://www.npmjs.com/package/google-tools-mcp for documentation.' + diagnosticsSection;
            }
        },
    });

    // --- Logout tool (always available) ---
    server.addTool({
        name: 'logout',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        description:
            'Log out of the current Google account by deleting the saved OAuth token. Run npx google-tools-mcp auth in a terminal before calling Google tools again.',
        parameters: z.object({}),
        execute: async () => {
            const { getTokenPath } = await import('../auth.js');
            const tokenPath = getTokenPath();
            try {
                await fs.unlink(tokenPath);
            } catch (err) {
                if (err.code !== 'ENOENT') throw err;
            }
            const { resetClients } = await import('../clients.js');
            resetClients();
            return JSON.stringify({
                success: true,
                message: 'Logged out. Run npx google-tools-mcp auth in a terminal before calling Google tools again.',
            });
        },
    });

    // --- Troubleshoot tool (always available) ---
    server.addTool({
        name: 'troubleshoot',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description:
            'Run a health check on google-tools-mcp: verify OAuth token, test API connectivity, show config and recent logs. Call this when tools are failing or behaving unexpectedly.',
        parameters: z.object({}),
        execute: async () => {
            const report = { auth: {}, services: {}, config: {}, recentLogs: null, environment: {} };

            // --- Auth status ---
            const { getTokenPath } = await import('../auth.js');
            const tokenPath = getTokenPath();
            try {
                const tokenContent = await fs.readFile(tokenPath, 'utf8');
                const token = JSON.parse(tokenContent);
                report.auth.tokenFile = 'present';
                report.auth.hasRefreshToken = !!token.refresh_token;
                report.auth.grantedScopes = token.scopes;
                report.auth.type = token.type || 'unknown';
            } catch (err) {
                report.auth.tokenFile = err.code === 'ENOENT' ? 'missing' : 'unreadable';
                report.auth.hasRefreshToken = false;
            }

            // Try refreshing token
            const { getAuthClientIfReady } = await import('../clients.js');
            const client = getAuthClientIfReady();
            if (client) {
                try {
                    const { credentials } = await client.refreshAccessToken();
                    client.setCredentials(credentials);
                    report.auth.status = 'valid';
                    report.auth.expiry = credentials.expiry_date
                        ? new Date(credentials.expiry_date).toISOString()
                        : 'unknown';
                } catch (err) {
                    report.auth.status = 'expired_or_revoked';
                    report.auth.refreshError = describeGoogleFailure(err, 'Token refresh failed.');
                }
            } else {
                report.auth.status = report.auth.tokenFile === 'present' ? 'not_initialized' : 'missing';
            }

            // --- Service probes ---
            if (client && report.auth.status === 'valid') {
                // Drive
                try {
                    const { drive: driveApi } = await import('@googleapis/drive');
                    const drive = driveApi({ version: 'v3', auth: client });
                    const res = await drive.about.get({ fields: 'user' });
                    report.services.drive = { status: 'ok', account: res.data.user?.emailAddress || 'unknown' };
                } catch (err) {
                    report.services.drive = { status: 'error', error: describeGoogleFailure(err, 'Service check failed.') };
                }

                // Gmail
                try {
                    const { gmail: gmailApi } = await import('@googleapis/gmail');
                    const gmail = gmailApi({ version: 'v1', auth: client });
                    const res = await gmail.users.getProfile({ userId: 'me' });
                    report.services.gmail = { status: 'ok', email: res.data.emailAddress || 'unknown' };
                } catch (err) {
                    report.services.gmail = { status: 'error', error: describeGoogleFailure(err, 'Service check failed.') };
                }

                // Calendar
                try {
                    const { calendar: calendarApi } = await import('@googleapis/calendar');
                    const calendar = calendarApi({ version: 'v3', auth: client });
                    await calendar.calendarList.list({ maxResults: 1 });
                    report.services.calendar = { status: 'ok' };
                } catch (err) {
                    report.services.calendar = { status: 'error', error: describeGoogleFailure(err, 'Service check failed.') };
                }

                // Forms — just check scope presence
                report.services.forms = {
                    status: !Array.isArray(report.auth.grantedScopes) ? 'unknown' :
                        report.auth.grantedScopes.some(s => SERVICE_SCOPES.forms.includes(s) || SERVICE_SCOPES.drive.includes(s)) ? 'configured' : 'no_scope',
                };

                // Docs/Sheets — covered by Drive auth
                report.services.docs = { status: report.services.drive.status === 'ok' ? 'ok (via Drive auth)' : 'unknown' };
                report.services.sheets = { status: report.services.drive.status === 'ok' ? 'ok (via Drive auth)' : 'unknown' };
            } else {
                report.services = { note: 'Skipped — auth not available' };
            }

            report.services.contacts = { status: contactsScopeStatus(report.auth.grantedScopes) };

            // --- Config summary ---
            const configDir = getConfigDir();
            report.config = {
                configDir,
                profile: process.env.GOOGLE_MCP_PROFILE || '(default)',
                tokenPath,
                credentialSource: process.env.GOOGLE_CLIENT_ID ? 'environment' : 'file',
                scopes: SCOPES,
                logFile: getLogFilePath() || '(disabled)',
                structuredLogFile: getStructuredLogFilePath() || '(disabled)',
                transport: process.env.GOOGLE_MCP_TRANSPORT || 'stdio',
                port: process.env.GOOGLE_MCP_PORT || '3939',
                loadedConfigFiles: getLoadedConfigFiles(),
                warnings: getConfigWarnings(),
            };

            // --- Privacy-safe recent activity ---
            const recent = readRecentToolCalls();
            if (recent.records.length > 0) {
                const toolCalls = {};
                const errorsByCode = {};
                const failures = [];
                for (const record of recent.records) {
                    toolCalls[record.tool] = (toolCalls[record.tool] || 0) + 1;
                    if (record.outcome !== 'ok') {
                        if (record.errCode !== null) errorsByCode[record.errCode] = (errorsByCode[record.errCode] || 0) + 1;
                        failures.push(publicActivity(record));
                    }
                }
                report.recentLogs = { source: recent.filePath, toolCalls, errorsByCode, lastFailures: failures.slice(-5) };
            } else {
                // Historical plain logs can contain raw upstream payloads.
                report.recentLogs = { toolCalls: {}, errorsByCode: {}, lastFailures: [] };
            }

            // --- Environment ---
            const __dirname = path.dirname(fileURLToPath(import.meta.url));
            let pkgVersion = 'unknown';
            try {
                const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
                const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
                pkgVersion = pkg.version;
            } catch {}
            report.environment = {
                serverVersion: pkgVersion,
                nodeVersion: process.version,
                platform: process.platform,
                osRelease: os.release(),
                arch: process.arch,
            };

            return JSON.stringify(report);
        },
    });

    // --- Feedback tool (always available) ---
    server.addTool({
        name: 'feedback',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description:
            'Draft feedback or a bug report for google-tools-mcp. Review the generated draft, then call again with confirmPublicPost: true and the returned draftId to publish exactly that reviewed draft. Recent activity requires explicit includeDiagnostics opt-in.',
        parameters: z.object({
            type: z.enum(['bug', 'feature']).describe('Type of feedback'),
            title: z.string().describe('Short summary'),
            description: z.string().describe('Detailed description of the issue or feature request'),
            includeDiagnostics: z.boolean().optional().default(false).describe('Include a privacy-safe recent activity summary. Review it before public submission.'),
            confirmPublicPost: z.boolean().optional().default(false).describe('Set true only after reviewing the generated draft to allow public submission.'),
            draftId: z.string().optional().describe('The draftId returned by the prior review call. Required when confirmPublicPost is true: publication always uses the exact reviewed title/body/label for that draftId, never any new text or diagnostics passed on this call.'),
        }),
        execute: async (args) => {
            pruneFeedbackDrafts();

            // Publishing never recomputes the draft from this call's own
            // arguments -- it only ever replays the exact title/body/label
            // that were returned for review under draftId. That is what
            // prevents a second call from smuggling in unreviewed text or
            // diagnostics under cover of confirmPublicPost: true (finding 13).
            if (args.confirmPublicPost) {
                const draft = args.draftId ? feedbackDrafts.get(args.draftId) : undefined;
                if (!draft) {
                    throw publicError('No matching reviewed draft found for that draftId. Call feedback with confirmPublicPost: false first to generate a fresh draft, then resubmit confirmPublicPost: true with the exact draftId returned from that call.');
                }
                feedbackDrafts.delete(args.draftId);

                const ghResult = await tryGhCli(draft.title, draft.body, draft.label);
                if (ghResult.ok) {
                    return JSON.stringify({
                        method: 'gh-cli',
                        issueUrl: ghResult.issueUrl,
                        note: 'Issue filed successfully via GitHub CLI.',
                    });
                }

                // Fallback: open pre-filled GitHub issue URL in the user's browser
                const params = new URLSearchParams({
                    title: draft.title,
                    body: draft.body,
                    labels: draft.label,
                });
                const url = `https://github.com/${REPO}/issues/new?${params.toString()}`;
                const opened = await openBrowser(url);

                return JSON.stringify({
                    method: 'browser-fallback',
                    ghCliUnavailableReason: ghResult.reason,
                    url,
                    browserOpened: opened,
                    markdown: draft.body,
                    note: url.length > 8000
                        ? 'The URL may be too long for some browsers. Use the markdown body to create the issue manually.'
                        : opened
                            ? 'Opened the pre-filled GitHub issue in your browser. Click "Submit new issue" to file it.'
                            : 'Could not auto-open browser. Please open the URL manually.',
                });
            }

            // Not publishing yet: build a fresh draft to review. Collect diagnostics
            const __dirname = path.dirname(fileURLToPath(import.meta.url));
            let pkgVersion = 'unknown';
            try {
                const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
                const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
                pkgVersion = pkg.version;
            } catch {}

            let authStatus = 'unknown';
            const { getTokenPath } = await import('../auth.js');
            const tokenPath = getTokenPath();
            try {
                await fs.access(tokenPath);
                const { getAuthClientIfReady } = await import('../clients.js');
                const client = getAuthClientIfReady();
                if (client) {
                    try {
                        await client.refreshAccessToken();
                        authStatus = 'valid';
                    } catch {
                        authStatus = 'expired_or_revoked';
                    }
                } else {
                    authStatus = 'not_initialized';
                }
            } catch {
                authStatus = 'missing';
            }

            const enabledScopes = Object.values(SERVICE_SCOPES).flat().map(s => s.split('/').pop());

            // Build markdown body
            const diagnostics = [
                `- **Server version:** ${pkgVersion}`,
                `- **Node version:** ${process.version}`,
                `- **OS:** ${process.platform} ${os.release()} (${process.arch})`,
                `- **Auth status:** ${authStatus}`,
                `- **Supported scopes:** ${enabledScopes.join(', ')}`,
            ].join('\n');

            const recent = args.includeDiagnostics ? readRecentToolCalls() : null;
            const recentDiagnostics = recent?.records?.length
                ? `\n\n## Recent Activity (review before submitting)\n\n${JSON.stringify(recent.records.slice(-20).map(publicActivity))}`
                : '';

            const body = [
                `## Description`,
                ``,
                args.description,
                ``,
                `<details>`,
                `<summary>Diagnostic Info</summary>`,
                ``,
                diagnostics + recentDiagnostics,
                ``,
                `</details>`,
            ].join('\n');

            const label = args.type === 'bug' ? 'bug' : 'enhancement';

            const draftId = randomUUID();
            feedbackDrafts.set(draftId, { title: args.title, body, label, createdAt: Date.now() });
            return JSON.stringify({
                method: 'review-required',
                draftId,
                markdown: body,
                note: 'Review this draft. Call feedback again with confirmPublicPost: true and this exact draftId to publish it. Changing the title, description, type, or includeDiagnostics on the publish call has no effect -- only the reviewed draft is ever published.',
            });
        },
    });
}
