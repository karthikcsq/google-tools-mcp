#!/usr/bin/env node
// google-tools-mcp — Combined Google Workspace MCP server
//
// Tool discovery uses a static catalog. Category handlers load on first use.
//
// Usage:
//   google-tools-mcp          Start the MCP server (default)
//   google-tools-mcp auth     Run the interactive OAuth flow
//   google-tools-mcp setup    Guided setup: enable APIs, create credentials, authenticate
//   google-tools-mcp doctor   Inspect setup without changing files or tokens
import { MCP_PROTOCOL_VERSION } from './protocolVersion.js';
import { SERVICE_SCOPES } from './authScopes.js';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { version: packageVersion } = require('../package.json');
const entrypointPath = fileURLToPath(import.meta.url);
const subcommand = process.argv[2];

const HELP_TEXT = [
    `google-tools-mcp ${packageVersion}`,
    '',
    'Usage: google-tools-mcp [command]',
    '',
    '  (no command)     Start the stdio MCP server',
    '  auth [--service SERVICE]  Authorize ' + Object.keys(SERVICE_SCOPES).map(service => service === 'gmail-delete' ? 'gmail-delete (permanent deletion)' : service).join(', '),
    '  auth start [--service SERVICE]  Print a remote authorization URL, flow ID and expiry (expiresAt) as JSON',
    '  auth complete FLOW_ID [--file PATH]  Read the redirect URL from a private file or piped stdin',
    "    Approve within 60 minutes of auth start and run auth complete promptly before expiresAt, because Google's short-lived code can expire earlier with invalid_grant.",
    '    Use the same version for auth start and auth complete, because 4.0.0 can reject and delete a 60-minute record as invalid.',
    '  setup [--reauth | --remove-client=codex|claude] Configure credentials and MCP clients',
    '  setup --non-interactive --oauth-client PATH --client codex|claude --transport stdio|http [--profile NAME] [--service contacts] [--port PORT] [--json] (or --client-id ID --client-secret SECRET)',
    '  update           Update this installation and show restart instructions',
    '  doctor [--json]  Inspect credentials, clients, and shared HTTP health',
    '  serve            Run the managed shared HTTP service in the foreground',
    '  start [--json]   Start or attach to the shared HTTP service',
    '  status [--json]  Report the effective transport and shared-service status',
    '  restart [--json] Stop, start, and authenticate a replacement service',
    '  stop [--json]    Stop the managed shared HTTP service',
    '',
].join('\n');
const KNOWN_COMMANDS = new Set(['auth', 'setup', 'update', 'doctor', 'serve', 'start', 'status', 'restart', 'stop']);
const EARLY_OPTION_SETS = Object.freeze({
    setup: new Set(['--reauth', '--remove-client=codex', '--remove-client=claude']),
    update: new Set(),
    doctor: new Set(['--json']),
    serve: new Set(),
    start: new Set(['--json']),
    status: new Set(['--json']),
    restart: new Set(['--json']),
    stop: new Set(['--json']),
});

function exitUnknown(argument) {
    process.stderr.write(`Unknown command or option: ${argument}\n\n${HELP_TEXT}`);
    process.exit(1);
}

// Keep introspection completely ahead of configuration, client, server, and
// category imports. Package managers, setup scripts, and diagnostics routinely
// call these with stdin held open, so falling through to stdio would hang.
if (subcommand === '--version' || subcommand === '-v') {
    process.stdout.write(`${packageVersion}\n`);
    process.exit(0);
}
if (subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
}
if (subcommand && !KNOWN_COMMANDS.has(subcommand)) {
    exitUnknown(subcommand);
}
const setupArgs = process.argv.slice(3);
const unattendedSetup = subcommand === 'setup' && !setupArgs.some(arg => arg === '--reauth' || arg.startsWith('--remove-client=')) &&
    (!process.stdin.isTTY || setupArgs.length > 0 || process.env.GOOGLE_MCP_NON_INTERACTIVE === '1');
if (unattendedSetup) {
    try {
        const { parseSetupOptions, configure } = await import('./unattendedSetup.js');
        const options = parseSetupOptions(setupArgs);
        if (options.profile) process.env.GOOGLE_MCP_PROFILE = options.profile;
        const result = await configure(options);
        console.log(options.json ? JSON.stringify(result) : result.summary);
        process.exitCode = 0;
    } catch (error) {
        const { redactDiagnostic } = await import('./errors.js');
        const detail = { ok: false, error: redactDiagnostic(error.message), ...(error.input && { input: error.input }), ...(error.changes && { changes: error.changes }) };
        console.error(JSON.stringify(detail));
        process.exitCode = 1;
    }
    process.exit(process.exitCode);
}
if (subcommand === 'setup' && setupArgs.includes('--reauth') && !process.stdin.isTTY) {
    console.error(JSON.stringify({ ok: false, error: 'Use auth start and auth complete for non-interactive consent.' }));
    process.exit(1);
}
const allowedOptions = EARLY_OPTION_SETS[subcommand];
if (allowedOptions) {
    const unknownOption = process.argv.slice(3).find((argument) => !allowedOptions.has(argument));
    if (unknownOption) exitUnknown(unknownOption);
}

// All non-introspection commands retain the established runtime imports. They
// deliberately happen only after the early exits above, so --version, help,
// and an unknown top-level argument never load credentials or the tool catalog.
const { logger } = await import('./logger.js');
const startingRuntime = !subcommand || subcommand === 'serve';
function logIncompleteStart(code) {
    logger.warn('Server exited before transport readiness.', { code });
}
const abortInterrupt = () => process.exit(130);
const abortTerminate = () => process.exit(143);
if (startingRuntime) {
    process.once('exit', logIncompleteStart);
    process.once('SIGINT', abortInterrupt);
    process.once('SIGTERM', abortTerminate);
}
const [
    { redactDiagnostic },
    { getConfigDir },
    { createUpdateNoticeReader, isUpdateCheckDisabled, checkForUpdate, fetchLatestVersion, versionReport, versionMessage },
    { assertSafeHttpBinding },
    { prepareMcpServerFactory, startV2HttpServer, startV2Stdio, installRuntimeLifecycle },
    httpLifecycle,
    { ensureHttpToken, publishHttpState, removeHttpState, removeHttpStateSync },
    { applyDoctorVersion, createDoctorDesiredEntryResolver, formatDoctorReport, formatToolCategories, resolveDoctorTransport },
    { selectCategories },
] = await Promise.all([
    import('./errors.js'),
    import('./config.js'),
    import('./updateCheck.js'),
    import('./httpAuth.js'),
    import('./mcpServer.js'),
    import('./httpLifecycle.js'),
    import('./httpState.js'),
    import('./doctor.js'),
    import('./tools/index.js'),
]);
const {
    assertHttpServiceConfigurationMatch, createPublishedState, getHttpServiceStatus, resolveHttpServiceConfig, restartHttpService,
    startHttpService, stopHttpService,
} = httpLifecycle;

// The only `stop` outcomes where the requested action actually completed (or
// there was nothing to stop). Everything else -- including any future status
// -- means the recorded process is still there and must exit non-zero.
const STOP_SUCCESS_STATUSES = new Set(['stopped', 'stale-state-removed', 'not-running']);

function statusOutput(report, json) {
    if (json) return `${JSON.stringify(report, null, 2)}\n`;
    let status;
    if (report.transport === 'stdio') {
        status = 'Configured transport: stdio. Shared HTTP service: not applicable. Run doctor to inspect credentials and client registrations.';
    } else if (!report.healthy) {
        status = `Shared HTTP service is not healthy (${report.service.status}).`;
    } else {
        status = `Shared HTTP service is healthy at ${report.state.url} (pid ${report.state.pid}, ` +
            `${report.identity.name} ${report.identity.version}, profile ${report.state.profile}, token source ${report.tokenSource}).`;
    }
    return `${status}\n${formatToolCategories(report.toolCategories)}\n`;
}

function effectiveTransport() {
    const configured = (process.env.GOOGLE_MCP_TRANSPORT || 'stdio').trim().toLowerCase();
    return configured === 'http' || configured === 'httpstream' ? 'http' : 'stdio';
}

function stdioStatusReport() {
    return {
        healthy: true,
        transport: 'stdio',
        service: { status: 'not-applicable', reason: 'stdio-transport' },
        oauth: { status: 'not-inspected', reason: 'run-doctor' },
    };
}

function httpStatusReport(report) {
    return {
        ...report,
        transport: 'http',
        service: { status: report.healthy ? 'healthy' : report.diagnostic || 'not-running' },
        oauth: { status: 'not-inspected', reason: 'run-doctor' },
    };
}


async function exitOperationsCli(code) {
    // Node's Windows fetch implementation releases an async libuv handle just
    // after the response body closes. An immediate process.exit can trip its
    // UV_HANDLE_CLOSING assertion; leave enough time for the SDK probe to
    // unwind even when parallel test workers are loading the event loop.
    await new Promise((resolve) => setTimeout(resolve, 250));
    process.exit(code);
}

// Lifecycle commands run before an MCP transport is opened. The default stdio
// path below continues to reserve stdout exclusively for protocol messages.
if (['start', 'status', 'restart', 'stop'].includes(subcommand)) {
    const json = process.argv.slice(3).includes('--json');
    const launch = { command: process.execPath, args: [entrypointPath] };
    try {
        if (subcommand === 'status') {
            let service;
            const transport = await resolveDoctorTransport({ getHttpStatus: async () => (service = await getHttpServiceStatus()) });
            const report = transport === 'stdio'
                ? stdioStatusReport()
                : httpStatusReport(service ?? await getHttpServiceStatus());
            report.toolCategories = Object.keys(selectCategories());
            process.stdout.write(statusOutput(report, json));
            await exitOperationsCli(report.healthy ? 0 : 1);
        }
        if (subcommand === 'stop') {
            const result = await stopHttpService();
            process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `Shared HTTP service: ${result.status}.\n`);
            // Anything other than a confirmed stop (or nothing having been
            // running to begin with) means the requested action did not
            // happen -- e.g. 'foreign-or-unverified' or 'auth-mismatch' leave
            // the recorded process alive and untouched. Callers such as shell
            // scripts and service managers must see a non-zero exit code in
            // that case, not just a status string they may not parse. New
            // statuses default to failure here rather than success. See finding 11.
            await exitOperationsCli(STOP_SUCCESS_STATUSES.has(result.status) ? 0 : 1);
        }
        const result = subcommand === 'restart'
            ? await restartHttpService({ launch })
            : await startHttpService({ launch });
        const state = result.state || result.started?.state;
        if (!state) {
            // restartHttpService can return a 'stop-timeout'/'stop-incomplete'
            // result with no started state when the previous process was not
            // confirmed stopped (finding 8). That is a failed restart, not a
            // silent success.
            process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `Shared HTTP service ${subcommand}: ${result.status}.\n`);
            await exitOperationsCli(1);
        }
        process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` :
            `Shared HTTP service ${result.status} at ${state.url}.\n`);
        await exitOperationsCli(0);
    } catch (error) {
        process.stderr.write(`Shared HTTP ${subcommand} failed: ${redactDiagnostic(error?.message || 'unknown failure')}\n`);
        await exitOperationsCli(1);
    }
}

// --- Setup subcommand ---
if (process.argv[2] === 'setup') {
    const { runSetup } = await import('./setup.js');
    try {
        const removal = process.argv.slice(3).find(arg => arg.startsWith('--remove-client='));
        if (removal) {
            const { readSetupManifest, writeSetupManifest } = await import('./service/setupManifest.js');
            const configDir = getConfigDir();
            const manifest = await readSetupManifest({ configDir });
            const client = removal.split('=')[1];
            if (!manifest?.selectedClients.includes(client)) throw new Error(`No recorded selection for ${client}.`);
            await writeSetupManifest({ ...manifest, configDir, selectedClients: manifest.selectedClients.filter(name => name !== client) });
            console.log(`Removed ${client} from the selected clients for this profile.`);
            process.exit(0);
        }
        await runSetup({ reauth: process.argv.slice(3).includes('--reauth') });
        process.exit(0);
    } catch (error) {
        console.error('\nSetup failed:', redactDiagnostic(error.message || error));
        process.exit(1);
    }
}

// --- Doctor subcommand ---
if (process.argv[2] === 'doctor') {
    const json = process.argv.slice(3).includes('--json');
    const toolCategories = Object.keys(selectCategories());
    const { createClientAdapters } = await import('./clientAdapters.js');
    const versionCheck = isUpdateCheckDisabled() ? Promise.resolve({ ...versionReport(packageVersion, null), status: 'disabled' })
        : fetchLatestVersion({ currentVersion: packageVersion }).then(latest => versionReport(packageVersion, latest));
    const { inspectSetup } = await import('./setupInspect.js');
    const { readSetupManifest } = await import('./service/setupManifest.js');
    try {
        const launch = { command: process.execPath, args: [entrypointPath] };
        const doctorTransport = await resolveDoctorTransport({ env: process.env, getHttpStatus: getHttpServiceStatus });
        const httpConfigForDoctor = doctorTransport === 'http' ? resolveHttpServiceConfig(process.env) : null;
        const transport = doctorTransport === 'http'
            ? { transport: 'http', url: httpConfigForDoctor.url, noAuth: httpConfigForDoctor.noAuth }
            : { transport: 'stdio' };
        const desiredEntries = await createDoctorDesiredEntryResolver({ launch, transport, env: process.env });
        const manifest = await readSetupManifest({ configDir: getConfigDir() });
        const report = await inspectSetup({
            adapters: createClientAdapters(),
            desiredEntries,
            requiredClients: manifest?.selectedClients || [],
            httpExpected: doctorTransport === 'http',
        });
        report.toolCategories = toolCategories;
        const exitCode = applyDoctorVersion(report, await versionCheck);
        process.stdout.write(formatDoctorReport(report, json));
        await exitOperationsCli(exitCode);
    } catch {
        process.stdout.write(formatDoctorReport({ version: await versionCheck, toolCategories, healthy: false, inspectionError: true, problems: ['Could not inspect setup.'], clients: [] }, json));
        await exitOperationsCli(2);
    }
}

// --- Auth subcommand ---
if (process.argv[2] === 'auth') {
    const { runAuthFlow } = await import('./auth.js');
    try {
        const { parseAuthService } = await import('./authScopes.js');
        const args = process.argv.slice(3);
        if (args[0] === 'start') {
            const { startRemoteAuth } = await import('./auth.js');
            const flow = await startRemoteAuth(parseAuthService(args.slice(1)));
            await new Promise((resolve, reject) => process.stdout.write(JSON.stringify(flow) + '\n',
                error => error ? reject(error) : resolve()));
        } else if (args[0] === 'complete') {
            const { completeRemoteAuth } = await import('./auth.js');
            if (!/^[a-f0-9]{48}$/.test(args[1]) || !(args.length === 2 || (args.length === 4 && args[2] === '--file'))) {
                throw new Error('Usage: auth complete FLOW_ID [--file PATH]. Supply the redirect through stdin or a private file.');
            }
            let callback;
            if (args.length === 4) {
                const { open } = await import('node:fs/promises');
                const handle = await open(args[3], 'r').catch(() => { throw new Error('Cannot open callback file.'); });
                try {
                    const stat = await handle.stat();
                    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) {
                        throw new Error('Use a private callback file (mode 0600).');
                    }
                    callback = await handle.readFile('utf8');
                } finally { await handle.close(); }
            } else {
                if (process.stdin.isTTY) throw new Error('Pipe the redirect URL on stdin or use --file PATH.');
                const timer = setTimeout(() => process.stdin.destroy(new Error('Redirect input timed out.')), 30_000);
                const chunks = [];
                let bytes = 0;
                try {
                    for await (const chunk of process.stdin) {
                        bytes += chunk.length;
                        if (bytes > 8192) throw new Error('Redirect input exceeds 8192 bytes.');
                        chunks.push(chunk);
                    }
                    callback = Buffer.concat(chunks).toString('utf8');
                } finally { clearTimeout(timer); }
            }
            await completeRemoteAuth(args[1], callback);
        } else {
            await runAuthFlow(parseAuthService(args));
            logger.info('Authorization complete. You can now start the MCP server.');
        }
        process.exit(0);
    } catch (error) {
        logger.error('Authorization failed:', error.message || error);
        process.exit(1);
    }
}

if (subcommand === 'update') {
    const { runUpdate, UpdateError } = await import('./updateCommand.js');
    try {
        console.log(await runUpdate({ installedVersion: packageVersion, entrypointPath }));
        await exitOperationsCli(0);
    } catch (error) {
        console.error('Update failed:', error instanceof UpdateError ? error.message : 'Could not inspect or update this installation.');
        await exitOperationsCli(1);
    }
}

// --- Transport selection ---
// Default is stdio (one server spawned per MCP client, the classic model).
// Set GOOGLE_MCP_TRANSPORT=http to run a single long-lived HTTP server that
// many clients share over a localhost URL — one process instead of one per
// client. Accepts "http" or "httpStream"; both now map to the same stateless
// 2026-07-28 HTTP runtime ("httpStream" is kept only so an existing config
// keeps starting, since there is no separate streamed transport any more).
const transportEnv = effectiveTransport();
const useHttp = subcommand === 'serve' || transportEnv === 'http';
// resolveHttpServiceConfig validates GOOGLE_MCP_PORT, GOOGLE_MCP_ENDPOINT,
// GOOGLE_MCP_HTTP_HOST, the profile, and the loopback-only deployment boundary.
let httpConfig = null;

// --- HTTP security ---
// The HTTP transport exposes the authenticated Google tool surface over a local
// URL. Gate it behind a bearer token + Origin validation and bind to loopback
// by default so it isn't reachable by untrusted local processes, browser-
// delivered requests, or the network. (PR #36 review)
if (useHttp) {
    // Refuse to start rather than log a warning after the fact: a non-loopback
    // host combined with GOOGLE_MCP_HTTP_NO_AUTH=1 is a remotely reachable,
    // completely unauthenticated server in front of Gmail/Drive/Docs/Calendar,
    // and an empty host after trimming can make Node bind to all interfaces.
    // Written straight to stderr (not the logger) so LOG_LEVEL=error/silent
    // can't hide the reason the process refused to start.
    try {
        httpConfig = resolveHttpServiceConfig(process.env);
        assertSafeHttpBinding(httpConfig);
    } catch (configError) {
        process.stderr.write(`FATAL: ${redactDiagnostic(configError.message)}\n`);
        process.exit(1);
    }
}
let httpToken = null;
let httpTokenInfo = null;
if (useHttp && !httpConfig.noAuth) {
    try {
        httpTokenInfo = await ensureHttpToken();
        httpToken = httpTokenInfo.token;
    } catch (tokenError) {
        process.stderr.write(`FATAL: Could not load the shared HTTP token (${redactDiagnostic(tokenError?.message || 'unknown failure')}).\n`);
        process.exit(1);
    }
}

// --- Process lifecycle logging ---
process.on('uncaughtException', (error) => {
    logger.error('Uncaught Exception:', error);
});
process.on('unhandledRejection', (reason, _promise) => {
    logger.error('Unhandled Promise Rejection:', reason);
});
process.on('exit', (code) => {
    logger.info("Process exiting with code", `${code}.`);
});

// --- Server startup ---
// One runtime: the official MCP SDK v2 facade in dist/mcpServer.js. Tools are
// preloaded once into a definition list, then each stdio connection / HTTP
// request gets a side-effect-free SDK server built from it.
const profile = (process.env.GOOGLE_MCP_PROFILE || 'default').trim() || 'default';
let ownsHttpState = false;
try {
    if (useHttp) {
        const existing = await getHttpServiceStatus();
        if (existing.healthy) {
            process.off('exit', logIncompleteStart);
            try {
                assertHttpServiceConfigurationMatch(existing, httpConfig, packageVersion);
            } catch (configurationError) {
                process.stderr.write(`FATAL: ${redactDiagnostic(configurationError.message)}\n`);
                await exitOperationsCli(1);
            }
            process.stderr.write(`Shared HTTP service is already healthy at ${existing.state.url}; attach clients to that instance.\n`);
            await exitOperationsCli(0);
        }
    }
    logger.info('Starting google-tools-mcp server...');
    let pendingNotice;
    const readNotice = createUpdateNoticeReader({ useHttp });
    const factory = await prepareMcpServerFactory({ logger, takeUpdateNotice: () => readNotice(pendingNotice) });
    // process.uptime() covers the whole life of this node process, including
    // module load time, so a slow number here means the server itself is
    // slow to boot. If this is fast (~1s) but the MCP client still reports a
    // long time-to-connect, the delay is happening before this process even
    // started — e.g. npx re-resolving the dependency tree on every launch.
    // See https://github.com/karthikcsq/google-tools-mcp/issues/46
    //
    // Measured inside each branch rather than once before them, so the number
    // covers the transport actually being brought up: binding a port is not
    // the same work as attaching to a stdio pipe.
    let runtime;
    let readyMs;
    if (useHttp) {
        // Bearer token + Origin are checked by the facade's middleware ahead of
        // the SDK handler, on every method and every path — there is no session
        // lifecycle left to dispatch on, and no legacy /sse or /messages route
        // to leave open.
        runtime = await startV2HttpServer(factory, {
            auth: { token: httpToken, noAuth: httpConfig.noAuth, allowedOrigins: httpConfig.allowedOrigins },
            endpoint: httpConfig.endpoint,
            host: httpConfig.host,
            port: httpConfig.port,
            profile,
            logger,
        });
        const published = await publishHttpState(createPublishedState(httpConfig, { version: packageVersion }));
        ownsHttpState = true;
        const httpRuntime = runtime;
        runtime = Object.freeze({
            ...httpRuntime,
            async close() {
                try { await httpRuntime.close(); }
                finally {
                    await removeHttpState({ expectedPid: process.pid });
                    ownsHttpState = false;
                }
            },
        });
        readyMs = Math.round(process.uptime() * 1000);
        logger.info("MCP Server running over HTTP at", `${published.url} in ${readyMs}ms.`);
        // "bearer-token", hyphenated: the log redactor treats `Bearer <word>`
        // as a credential and would rewrite the unhyphenated phrase to
        // "Bearer [REDACTED] required".
        logger.info("Auth:", `${httpConfig.noAuth ? 'DISABLED (GOOGLE_MCP_HTTP_NO_AUTH) — do not use on a shared machine' : `bearer-token required (${httpTokenInfo.source})`}; bound to ${httpConfig.host}.`);
        logger.info('Shared mode: point every client at this URL instead of spawning one stdio server per client.');
        logger.info("index diagnostic:", 'HTTP is stateless (MCP ' + MCP_PROTOCOL_VERSION + '): no Mcp-Session-Id, no /sse, and read state is never carried ' +
            'between requests. Docs edits over HTTP need the readHandle returned by readDocument; guarded Sheets and ' +
            'Drive edits are stdio-only in this release.');
        logger.info("index diagnostic:", 'One process serves one configured Google profile and one effective service principal. ' +
            'Multiple profiles or horizontal scale are out of scope for this release.');
    } else {
        runtime = startV2Stdio(factory, { profile, logger });
        readyMs = Math.round(process.uptime() * 1000);
        logger.info("MCP Server running using stdio in", `${readyMs}ms. Awaiting client connection...`);
    }
    process.off('exit', logIncompleteStart);
    process.off('SIGINT', abortInterrupt);
    process.off('SIGTERM', abortTerminate);
    if (readyMs > 5000) {
        logger.warn("index diagnostic:", `Startup took ${readyMs}ms. If the MCP client also reports a long connection time, ` +
            'this process itself is slow — check for antivirus/disk contention. If this number is small ' +
            'but the client-reported connect time is much larger (e.g. near 30000ms), the delay is happening ' +
            'before this process starts (commonly npx re-resolving the dependency tree on every launch); ' +
            'see the README troubleshooting section for a fix.');
    }
    logger.info('Run npx google-tools-mcp auth in a terminal to authorize Google access.');
    // One lifecycle owner for SIGINT/SIGTERM and, on stdio, the stdin-EOF
    // shutdown path the SDK's own transport does not provide.
    installRuntimeLifecycle(runtime, { useStdio: !useHttp, logger });

    // Best-effort update nudge. This runs AFTER the transport above is
    // already established, and is deliberately not awaited: a slow or
    // unreachable registry can never delay or block the MCP handshake this
    // way. checkForUpdate() is itself time-boxed and caches its result, so
    // most launches don't even make a network call. See updateCheck.js for
    // why this exists: pointing MCP clients at a fixed global-install path
    // (see setup.js) fixed the npx timeout race but also means nothing else
    // ever re-runs `npm install -g` to pick up new releases.
    checkForUpdate({ currentVersion: packageVersion, configDir: getConfigDir() })
        .then((result) => {
            if (result?.updateAvailable) {
                pendingNotice = versionMessage(versionReport(packageVersion, result.latestVersion));
                logger.warn('Package update:', pendingNotice);
            }
        })
        .catch(() => {
            // checkForUpdate() already swallows its own errors; this catch
            // only guards against a truly unexpected throw so it can never
            // surface as an unhandled rejection.
        });
} catch (startError) {
    if (startError?.code === 'EADDRINUSE' && httpConfig) {
        process.stderr.write(`FATAL: Port ${httpConfig.port} is already in use by an unmanaged or unhealthy process. ` +
            'Stop that process or set GOOGLE_MCP_PORT to a free loopback port, then update client URLs.\n');
    } else {
        logger.error('FATAL: Server failed to start:', startError.message || startError);
    }
    process.exit(1);
}

process.on('exit', () => {
    if (ownsHttpState) removeHttpStateSync({ expectedPid: process.pid });
});
