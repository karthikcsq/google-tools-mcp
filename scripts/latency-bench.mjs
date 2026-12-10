#!/usr/bin/env node
// Tool-call latency benchmark (issue #225, workstream P).
//
// Drives real tool handlers through the production MCP facade (stdio framing
// over in-memory streams, lazy catalog registration, request context) against
// the offline Google backend, instruments every fake Google round trip, then
// replays each call's recorded dependency graph under a seeded heavy-tailed
// network model. Deterministic and offline: no credentials, no network.
//
//   npm run bench:latency                 # report
//   npm run bench:latency -- --json       # machine-readable
//   npm run bench:latency -- --trace      # print each tool's round trips
//
// What is measured vs. modelled:
//   measured  round trips, serial depth (longest chain of requests that wait on
//             each other), server overhead (wall time with zero-latency fakes),
//             cold first-call cost (fresh process: category import + client
//             construction), warm-up duration.
//   modelled  network time. Each round trip draws from the model below; the
//             connection pool, idle keep-alive expiry, connect timeouts and
//             retries follow the policy the code exports from dist/clients.js
//             (googleRequestPolicy), or Node/gaxios defaults when it exports none.
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = new Set(process.argv.slice(2));

// ---------------------------------------------------------------------------
// Latency model. Calibrated so the baseline's usage-weighted distribution
// reproduces the maintainer's real log (ok calls >= 60 ms: p50 97, p95 473,
// p99 1,260 ms) — see the "calibration" line of the report.
// ---------------------------------------------------------------------------
const MODEL = Object.freeze({
    seed: 225,
    sessions: 4_000,
    callsPerSession: 25,          // mean of a geometric session length
    thinkTimeMs: { median: 2_000, sigma: 1.4 },      // gap between tool calls (scripted and agent mix)
    firstCallAfterStartMs: { median: 6_000, sigma: 0.8 }, // handshake -> first tools/call
    request: { median: 25, sigma: 0.7 },              // Google time on a warm connection
    slowResponse: { p: 0.0025, minMs: 600, maxMs: 3_000 }, // rare slow Google responses
    connect: { median: 40, sigma: 0.6 },              // TCP + TLS on a fresh connection
    connectStall: { p: 0.003, minMs: 3_000, maxMs: 10_000 }, // observed 7.7 s / 9.7 s handshakes
    tokenRefresh: { median: 110, sigma: 0.4 },        // oauth2.googleapis.com round trip
    tokenLifetimeMs: 3_600_000,
    ...JSON.parse(process.env.BENCH_MODEL ?? '{}'), // calibration aid: override fields as JSON
});

// Approximate share of calls per tool in the maintainer's usage log (rounded;
// tools not benchmarked here are left out and the rest renormalised).
const USAGE = Object.freeze({
    readDocument: 2280, appendText: 831, modifyText: 650, batchModifyText: 241,
    replaceRangeWithMarkdown: 193, deleteRange: 115, findAndReplace: 64,
    replaceDocumentWithMarkdown: 48, appendMarkdown: 22, createDocument: 119,
    copyFile: 15, listDriveFiles: 4, listFolderContents: 15, readSpreadsheet: 71,
    writeSpreadsheet: 25, batchWrite: 21, clearRange: 21, getSpreadsheetInfo: 42,
    deleteSheet: 10, createSpreadsheet: 4,
});

const HOSTS = { docs: 'docs.googleapis.com', sheets: 'sheets.googleapis.com', drive: 'www.googleapis.com' };
const OAUTH_HOST = 'oauth2.googleapis.com';
const CATEGORY = {
    readDocument: 'documents', appendText: 'documents', modifyText: 'documents', batchModifyText: 'documents',
    replaceRangeWithMarkdown: 'documents', deleteRange: 'documents', findAndReplace: 'documents',
    replaceDocumentWithMarkdown: 'documents', appendMarkdown: 'documents',
    createDocument: 'files', copyFile: 'files', listDriveFiles: 'files', listFolderContents: 'files',
    readSpreadsheet: 'spreadsheets', writeSpreadsheet: 'spreadsheets', batchWrite: 'spreadsheets',
    clearRange: 'spreadsheets', getSpreadsheetInfo: 'spreadsheets', deleteSheet: 'spreadsheets',
    createSpreadsheet: 'spreadsheets',
};

// ---------------------------------------------------------------------------
// Instrumented offline backend
// ---------------------------------------------------------------------------
const trace = { active: null, seq: 0 };

function instrument(client, root) {
    const seen = new Set();
    const visit = (node, prefix) => {
        if (!node || typeof node !== 'object' || seen.has(node)) return;
        seen.add(node);
        const keys = new Set([...Object.keys(node), ...Object.getOwnPropertyNames(Object.getPrototypeOf(node) ?? {})]);
        for (const key of keys) {
            if (key === 'constructor') continue;
            let value;
            try { value = node[key]; } catch { continue; }
            if (typeof value === 'function' && typeof value.name === 'string') {
                const method = `${prefix}.${key}`;
                const original = value;
                node[key] = async function instrumented(...args) {
                    const record = trace.active ? { method, host: HOSTS[root], params: args[0], start: ++trace.seq, end: null } : null;
                    if (record) {
                        record.after = trace.active.filter((r) => r.end !== null).map((r) => r.index);
                        record.index = trace.active.length;
                        trace.active.push(record);
                    }
                    // Resolve on a later macrotask so requests issued together
                    // overlap and the dependency graph reflects real concurrency.
                    await new Promise((resolve) => setImmediate(resolve));
                    try { return await original.apply(node, args); }
                    finally { if (record) record.end = ++trace.seq; }
                };
            } else if (value && typeof value === 'object') visit(value, `${prefix}.${key}`);
        }
    };
    visit(client, root);
}

// Minimal behaviour the offline backend does not model but the measured tools
// need: formatting requests are accepted and ignored (latency, not rendering,
// is under test), replaceAllText and sheet structure changes are applied.
function extendOffline(docs, sheets, drive) {
    // Raw methods are captured before instrument() wraps the clients, so these
    // helper reads are not counted as round trips.
    const docsBatch = docs.documents.batchUpdate.bind(docs.documents);
    const docsGet = docs.documents.get.bind(docs.documents);
    const driveUpdate = drive.files.update.bind(drive.files);
    docs.documents.batchUpdate = async (params) => {
        const requests = params.requestBody.requests;
        const kept = [];
        for (const request of requests) {
            if (request.insertText || request.deleteContentRange) kept.push(request);
            else if (request.replaceAllText) {
                const { containsText, replaceText } = request.replaceAllText;
                const current = (await docsGet({ documentId: params.documentId })).data;
                const text = current.body.content.map((e) => e.paragraph?.elements?.map((r) => r.textRun?.content ?? '').join('') ?? '').join('');
                let at = text.indexOf(containsText.text);
                const edits = [];
                while (at >= 0) { edits.push(at); at = text.indexOf(containsText.text, at + containsText.text.length); }
                for (const offset of edits.reverse()) {
                    kept.push({ deleteContentRange: { range: { startIndex: offset + 1, endIndex: offset + 1 + containsText.text.length } } });
                    if (replaceText) kept.push({ insertText: { location: { index: offset + 1 }, text: replaceText } });
                }
            }
        }
        const writeControl = params.requestBody.writeControl;
        const effective = kept.length ? kept : [{ insertText: { location: { index: 1 }, text: '' } }];
        const result = await docsBatch({ ...params, requestBody: { requests: effective, ...(writeControl ? { writeControl } : {}) } });
        return { data: { ...result.data, replies: requests.map(() => ({})) } };
    };
    const valuesUpdate = sheets.spreadsheets.values.update.bind(sheets.spreadsheets.values);
    sheets.spreadsheets.values.batchUpdate = async ({ spreadsheetId, requestBody }) => {
        const responses = [];
        for (const { range, values } of requestBody.data) {
            responses.push((await valuesUpdate({ spreadsheetId, range, valueInputOption: requestBody.valueInputOption, requestBody: { values } })).data);
        }
        return { data: { spreadsheetId, totalUpdatedCells: responses.reduce((n, r) => n + r.updatedCells, 0), responses } };
    };
    sheets.spreadsheets.batchUpdate = async (params) => {
        await driveUpdate({ fileId: params.spreadsheetId, requestBody: {} });
        return { data: { spreadsheetId: params.spreadsheetId, replies: params.requestBody.requests.map(() => ({})) } };
    };
}

// ---------------------------------------------------------------------------
// Scenarios: unmeasured setup through the same MCP client, then one measured call.
// ---------------------------------------------------------------------------
const DOC_TEXT = '# Title\n\nalpha paragraph\n\n## Section\n\nbeta paragraph with words\n\ngamma closing line\n';

function scenarios(env) {
    const { call, api, folderId } = env;
    let counter = 0;
    const newDoc = async () => {
        const created = await api.drive.files.create({ requestBody: { name: `bench-${++counter}`, mimeType: 'application/vnd.google-apps.document', parents: [folderId] } });
        const documentId = created.data.id;
        await api.docs.documents.batchUpdate({ documentId, requestBody: { requests: [{ insertText: { location: { index: 1 }, text: DOC_TEXT } }] } });
        return documentId;
    };
    const readDoc = async () => {
        const documentId = await newDoc();
        const read = await call('readDocument', { documentId, format: 'markdown' });
        return { documentId, readHandle: read.readHandle };
    };
    const newSheet = async () => {
        const created = await api.drive.files.create({ requestBody: { name: `bench-sheet-${++counter}`, mimeType: 'application/vnd.google-apps.spreadsheet', parents: [folderId] } });
        const spreadsheetId = created.data.id;
        await api.sheets.spreadsheets.values.update({ spreadsheetId, range: 'Sheet1!A1:C3', valueInputOption: 'RAW', requestBody: { values: [['a', 'b', 'c'], ['1', '2', '3'], ['4', '5', '6']] } });
        return spreadsheetId;
    };
    const readSheet = async (range = 'Sheet1!A1:C3') => {
        const spreadsheetId = await newSheet();
        const read = await call('readSpreadsheet', { spreadsheetId, range });
        return { spreadsheetId, readHandle: read.readHandle };
    };
    return {
        readDocument: async () => ({ documentId: await newDoc(), format: 'markdown' }),
        appendText: async () => ({ ...(await readDoc()), text: '\nappended line' }),
        modifyText: async () => ({ ...(await readDoc()), target: { textToFind: 'beta' }, text: 'BETA' }),
        batchModifyText: async () => ({ ...(await readDoc()), operations: [
            { target: { textToFind: 'alpha' }, text: 'ALPHA' }, { target: { textToFind: 'gamma' }, text: 'GAMMA' },
        ] }),
        replaceRangeWithMarkdown: async () => ({ ...(await readDoc()), target: { startIndex: 10, endIndex: 26 }, markdown: 'new **beta** text' }),
        deleteRange: async () => ({ ...(await readDoc()), startIndex: 2, endIndex: 4 }),
        findAndReplace: async () => ({ ...(await readDoc()), findText: 'alpha', replaceText: 'omega' }),
        replaceDocumentWithMarkdown: async () => ({ ...(await readDoc()), markdown: '# Title\n\nnew body\n\n- one\n- two\n' }),
        appendMarkdown: async () => ({ ...(await readDoc()), markdown: '## More\n\nextra paragraph\n' }),
        createDocument: async () => ({ title: `created-${++counter}`, parentFolderId: folderId, initialContent: '# Hello\n\nworld', contentFormat: 'markdown' }),
        copyFile: async () => ({ fileId: await newDoc(), parentFolderId: folderId }),
        listDriveFiles: async () => ({ maxResults: 20 }),
        listFolderContents: async () => ({ folderId }),
        readSpreadsheet: async () => ({ spreadsheetId: await newSheet(), range: 'Sheet1!A1:C3' }),
        writeSpreadsheet: async () => ({ ...(await readSheet()), range: 'Sheet1!A2:C2', values: [['7', '8', '9']], valueInputOption: 'RAW' }),
        batchWrite: async () => {
            const spreadsheetId = await newSheet();
            const read = await call('readSpreadsheet', { spreadsheetId, ranges: ['Sheet1!A1:C1', 'Sheet1!A3:C3'] });
            return { spreadsheetId, readHandle: read.readHandle, valueInputOption: 'RAW', data: [
                { range: 'Sheet1!A1:C1', values: [['x', 'y', 'z']] }, { range: 'Sheet1!A3:C3', values: [['p', 'q', 'r']] },
            ] };
        },
        clearRange: async () => ({ ...(await readSheet()), range: 'Sheet1!A1:C3' }),
        getSpreadsheetInfo: async () => ({ spreadsheetId: await newSheet() }),
        deleteSheet: async () => {
            const spreadsheetId = await newSheet();
            const info = await call('getSpreadsheetInfo', { spreadsheetId });
            const values = await call('readSpreadsheet', { spreadsheetId, range: 'Sheet1!A1:Z1000' });
            return { spreadsheetId, sheetId: 0, readHandle: info.readHandle, valueReadHandle: values.readHandle };
        },
        createSpreadsheet: async () => ({ title: `sheet-${++counter}`, parentFolderId: folderId }),
    };
}

// Must run before any dist/ import: it points config, logs and working copies
// at a temporary directory and swaps dist/clients.js for the offline backend.
async function bootBackend() {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtm-latency-bench-'));
    const { installOfflineBackend } = await import('./agent-testing/offline.mjs');
    await installOfflineBackend({ folderId: 'bench_root', workspaceDir });
    const offline = await import('./agent-testing/offline-clients.mjs');
    const api = { docs: await offline.getDocsClient(), drive: await offline.getDriveClient(), sheets: await offline.getSheetsClient() };
    extendOffline(api.docs, api.sheets, api.drive);
    return { api, workspaceDir };
}

async function collectTraces({ api, workspaceDir }, { repeats = 5 } = {}) {
    instrument(api.docs, 'docs');
    instrument(api.drive, 'drive');
    instrument(api.sheets, 'sheets');
    const server = await startServer();
    const env = { call: server.call, api, folderId: 'bench_root' };
    const results = {};
    const scenario = scenarios(env);
    const only = process.env.BENCH_ONLY?.split(',');
    for (const [tool, setup] of Object.entries(scenario)) {
        if (only && !only.includes(tool)) continue;
        const runs = [];
        for (let i = 0; i < repeats; i += 1) {
            const args = await setup();
            trace.active = [];
            const started = performance.now();
            let error = null;
            try { await server.call(tool, args); } catch (caught) { error = String(caught.message).slice(0, 400); }
            const wallMs = performance.now() - started;
            runs.push({ wallMs, requests: trace.active.map(({ method, host, after, index }) => ({ method, host, after, index })), error });
            trace.active = null;
        }
        results[tool] = runs;
    }
    await server.close();
    await fs.rm(workspaceDir, { recursive: true, force: true });
    return results;
}

function serialDepth(requests) {
    const depth = [];
    for (const request of requests) depth[request.index] = 1 + Math.max(0, ...request.after.map((i) => depth[i]));
    return Math.max(0, ...depth);
}

// ---------------------------------------------------------------------------
// Cold first call: a fresh process per category, first call minus warm cost.
// ---------------------------------------------------------------------------
const COLD_PROBES = { documents: 'readDocument', files: 'listFolderContents', spreadsheets: 'getSpreadsheetInfo' };

async function coldChild(category) {
    const { api, workspaceDir } = await bootBackend();
    const server = await startServer();
    const tools = await import('../dist/tools/index.js');
    let warmupMs = null;
    if (typeof tools.warmUpToolCategories === 'function' && process.env.BENCH_WARM === '1') {
        const started = performance.now();
        await tools.warmUpToolCategories();
        warmupMs = performance.now() - started;
    }
    const setup = scenarios({ call: server.call, api, folderId: 'bench_root' })[COLD_PROBES[category]];
    const timeCall = async () => {
        const args = await setup();
        const started = performance.now();
        await server.call(COLD_PROBES[category], args);
        return performance.now() - started;
    };
    const first = await timeCall();
    const warm = [];
    for (let i = 0; i < 5; i += 1) warm.push(await timeCall());
    await server.close();
    await fs.rm(workspaceDir, { recursive: true, force: true });
    process.stdout.write(JSON.stringify({ category, coldMs: Math.max(0, first - quantile(warm, 0.5)), warmupMs }));
}

async function measureCold({ runs = 3, warm = false } = {}) {
    const result = {};
    for (const category of Object.keys(COLD_PROBES)) {
        const samples = [];
        let warmup = [];
        for (let i = 0; i < runs; i += 1) {
            const out = await new Promise((resolve, reject) => {
                const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--cold-child', category], {
                    env: { ...process.env, BENCH_WARM: warm ? '1' : '0' }, stdio: ['ignore', 'pipe', 'ignore'],
                });
                let text = '';
                child.stdout.on('data', (chunk) => { text += chunk; });
                child.on('exit', (code) => (code === 0 ? resolve(JSON.parse(text)) : reject(new Error(`cold child ${category} exited ${code}`))));
            });
            samples.push(out.coldMs);
            if (out.warmupMs !== null) warmup.push(out.warmupMs);
        }
        result[category] = { coldMs: quantile(samples, 0.5), warmupMs: warmup.length ? quantile(warmup, 0.5) : null };
    }
    return result;
}

// ---------------------------------------------------------------------------
// Network replay under the model
// ---------------------------------------------------------------------------
function rng(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
function normal(random) {
    const u = Math.max(random(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
}
const lognormal = (random, { median, sigma }) => median * Math.exp(sigma * normal(random));
const uniform = (random, min, max) => min + (max - min) * random();
function quantile(values, q) {
    if (!values.length) return NaN;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

async function loadPolicy() {
    // `?policy` resolves to a different URL than the module the offline loader
    // swaps, so this reads the production module's exported policy.
    const real = await import(`${pathToFileURL(path.join(ROOT, 'dist', 'clients.js')).href}?policy`);
    const tools = await import('../dist/tools/index.js');
    const declared = real.GOOGLE_REQUEST_POLICY ?? {};
    return {
        source: real.GOOGLE_REQUEST_POLICY ? 'dist/clients.js GOOGLE_REQUEST_POLICY' : 'Node/gaxios defaults (no policy exported)',
        // Node >= 19 https.globalAgent: keepAlive with a 5 s idle socket timeout.
        keepAliveIdleMs: declared.keepAliveIdleMs ?? 5_000,
        connectTimeoutMs: declared.connectTimeoutMs ?? Infinity,
        connectAttempts: declared.connectAttempts ?? 1,
        proactiveTokenRefresh: Boolean(declared.proactiveTokenRefresh),
        warmUp: typeof tools.warmUpToolCategories === 'function',
    };
}

function replay(requests, startAt, pools, policy, random) {
    const finish = [];
    for (const request of requests) {
        const begin = Math.max(0, ...request.after.map((i) => finish[i]));
        const at = startAt + begin;
        const pool = pools[request.host] ??= [];
        let socket = pool.find((s) => s.idleSince <= at && at - s.idleSince <= policy.keepAliveIdleMs);
        let connectMs = 0;
        if (!socket) {
            for (let attempt = 1; ; attempt += 1) {
                let cost = lognormal(random, MODEL.connect);
                if (random() < MODEL.connectStall.p) cost += uniform(random, MODEL.connectStall.minMs, MODEL.connectStall.maxMs);
                if (cost <= policy.connectTimeoutMs || attempt >= policy.connectAttempts) { connectMs += cost; break; }
                connectMs += policy.connectTimeoutMs;
            }
            socket = { idleSince: Infinity };
            pool.push(socket);
        }
        let serverMs = lognormal(random, request.host === OAUTH_HOST ? MODEL.tokenRefresh : MODEL.request);
        if (random() < MODEL.slowResponse.p) serverMs += uniform(random, MODEL.slowResponse.minMs, MODEL.slowResponse.maxMs);
        finish[request.index] = begin + connectMs + serverMs;
        socket.idleSince = startAt + finish[request.index];
    }
    return Math.max(0, ...finish);
}

// includeMeasured=false is the deterministic network view (same code -> same
// numbers on any host); true adds this host's measured CPU and cold-start cost.
function simulate({ traces, cold, policy, includeMeasured }) {
    const random = rng(MODEL.seed);
    const tools = Object.keys(USAGE).filter((tool) => traces[tool]);
    const total = tools.reduce((n, tool) => n + USAGE[tool], 0);
    const pick = () => {
        let target = random() * total;
        for (const tool of tools) { target -= USAGE[tool]; if (target <= 0) return tool; }
        return tools.at(-1);
    };
    const client = Object.fromEntries(tools.map((tool) => [tool, []]));
    const serverSide = [];
    for (let session = 0; session < MODEL.sessions; session += 1) {
        const pools = {};
        const loaded = new Set();
        let tokenValidUntil = policy.proactiveTokenRefresh ? Infinity : -Infinity;
        let now = lognormal(random, MODEL.firstCallAfterStartMs);
        const calls = 1 + Math.floor(Math.log(Math.max(random(), 1e-12)) / Math.log(1 - 1 / MODEL.callsPerSession));
        for (let i = 0; i < calls; i += 1) {
            const tool = pick();
            const { requests } = traces[tool];
            const overheadMs = includeMeasured ? traces[tool].overheadMs : 0;
            let importMs = 0;
            const category = CATEGORY[tool];
            if (includeMeasured && !loaded.has(category)) {
                loaded.add(category);
                const { coldMs, warmupMs } = cold[category];
                // With warm-up the category loads in the background from t=0;
                // a call that arrives first only waits for the remainder.
                importMs = policy.warmUp && warmupMs !== null ? Math.max(0, warmupMs - now) : coldMs;
            }
            let authMs = 0;
            if (now >= tokenValidUntil) {
                authMs = replay([{ index: 0, after: [], host: OAUTH_HOST }], now, pools, policy, random);
                tokenValidUntil = now + MODEL.tokenLifetimeMs - 300_000;
            }
            const networkMs = replay(requests, now + importMs + authMs, pools, policy, random);
            const latency = importMs + authMs + overheadMs + networkMs;
            client[tool].push(latency);
            serverSide.push(latency - importMs);
            now += latency + lognormal(random, MODEL.thinkTimeMs);
        }
    }
    const all = Object.values(client).flat();
    return { client, all, serverSide };
}

function summarize(values) {
    return { p50: quantile(values, 0.5), p95: quantile(values, 0.95), p99: quantile(values, 0.99) };
}

async function main() {
    const backend = await bootBackend();
    const policy = await loadPolicy();
    // BENCH_REUSE=<file> caches the measured half so the model can be re-run
    // without re-measuring (calibration work). Never use it for before/after.
    const cached = process.env.BENCH_REUSE ? await fs.readFile(process.env.BENCH_REUSE, 'utf8').then(JSON.parse, () => null) : null;
    let { traces, cold } = cached ?? {};
    if (!cached) {
        const raw = await collectTraces(backend, { repeats: 5 });
        traces = {};
        for (const [tool, runs] of Object.entries(raw)) {
            const failed = runs.find((run) => run.error);
            if (failed) throw new Error(`${tool} scenario failed: ${failed.error}`);
            const { requests } = runs.at(-1);
            traces[tool] = { requests, overheadMs: quantile(runs.map((run) => run.wallMs), 0.5) };
        }
        cold = argv.has('--no-cold') ? null : await measureCold({ warm: policy.warmUp });
        if (process.env.BENCH_REUSE) await fs.writeFile(process.env.BENCH_REUSE, JSON.stringify({ traces, cold }));
    }
    const round = (stats) => Object.fromEntries(Object.entries(summarize(stats)).map(([k, v]) => [k, Math.round(v)]));
    const network = simulate({ traces, cold, policy, includeMeasured: false });
    const measured = cold ? simulate({ traces, cold, policy, includeMeasured: true }) : null;
    const weight = (tool) => USAGE[tool] / Object.keys(traces).reduce((n, t) => n + USAGE[t], 0);
    const perTool = Object.fromEntries(Object.entries(traces).map(([tool, { requests, overheadMs }]) => [tool, {
        roundTrips: requests.length, serialDepth: serialDepth(requests), ...round(network.client[tool]), cpuMs: Math.round(overheadMs),
    }]));
    const weighted = {
        roundTrips: +Object.entries(perTool).reduce((n, [tool, row]) => n + weight(tool) * row.roundTrips, 0).toFixed(2),
        serialDepth: +Object.entries(perTool).reduce((n, [tool, row]) => n + weight(tool) * row.serialDepth, 0).toFixed(2),
        ...round(network.all),
    };
    const report = {
        policy, model: MODEL, perTool, weighted, cold,
        clientView: measured && round(measured.all),
        calibration: measured && { model: round(measured.serverSide), log: { p50: 97, p95: 473, p99: 1260 } },
    };
    if (argv.has('--json')) { console.log(JSON.stringify(report, null, 2)); return; }
    const pad = (value, width) => String(value).padStart(width);
    console.log(`policy: ${policy.source}; keep-alive idle ${policy.keepAliveIdleMs} ms, connect timeout ${policy.connectTimeoutMs} ms x${policy.connectAttempts}, proactive token refresh ${policy.proactiveTokenRefresh}, warm-up ${policy.warmUp}`);
    console.log(`\nnetwork model (deterministic, seed ${MODEL.seed}); cpu = measured server time per call on this host`);
    console.log(`${'tool'.padEnd(28)}${pad('trips', 6)}${pad('depth', 6)}${pad('p50', 7)}${pad('p95', 7)}${pad('p99', 7)}${pad('cpu', 7)}`);
    for (const [tool, row] of Object.entries(perTool)) {
        console.log(`${tool.padEnd(28)}${pad(row.roundTrips, 6)}${pad(row.serialDepth, 6)}${pad(row.p50, 7)}${pad(row.p95, 7)}${pad(row.p99, 7)}${pad(row.cpuMs, 7)}`);
        if (argv.has('--trace')) for (const r of traces[tool].requests) console.log(`      ${r.index} ${r.method} after[${r.after.join(',')}]`);
    }
    console.log(`${'usage-weighted'.padEnd(28)}${pad(weighted.roundTrips, 6)}${pad(weighted.serialDepth, 6)}${pad(weighted.p50, 7)}${pad(weighted.p95, 7)}${pad(weighted.p99, 7)}`);
    if (!measured) return;
    console.log(`\ncold first call per category, measured (ms): ${Object.entries(cold).map(([c, v]) => `${c} ${Math.round(v.coldMs)}${v.warmupMs !== null ? ` (warm-up ${Math.round(v.warmupMs)})` : ''}`).join(', ')}`);
    console.log(`client view (network + measured cpu + cold first calls): p50 ${report.clientView.p50} / p95 ${report.clientView.p95} / p99 ${report.clientView.p99} ms`);
    console.log(`calibration, server-side as logged (excludes category import): p50 ${report.calibration.model.p50} / p95 ${report.calibration.model.p95} / p99 ${report.calibration.model.p99} ms; real log 97 / 473 / 1260 ms`);
}

if (argv.has('--cold-child')) await coldChild(process.argv[process.argv.indexOf('--cold-child') + 1]);
else if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();

// ---------------------------------------------------------------------------
// In-process MCP client over the production stdio facade
// ---------------------------------------------------------------------------
async function startServer() {
    const { prepareMcpServerFactory, startV2Stdio } = await import('../dist/mcpServer.js');
    const { PROTOCOL_VERSION } = await import('./agent-testing/common.mjs');
    const factory = await prepareMcpServerFactory();
    const input = new PassThrough();
    const output = new PassThrough();
    const runtime = startV2Stdio(factory, { profile: 'latency-bench', input, output });
    let buffer = '';
    let nextId = 1;
    const pending = new Map();
    output.setEncoding('utf8');
    output.on('data', (chunk) => {
        buffer += chunk;
        for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
            const line = buffer.slice(0, at).trim();
            buffer = buffer.slice(at + 1);
            if (!line) continue;
            const message = JSON.parse(line);
            pending.get(message.id)?.(message);
            pending.delete(message.id);
        }
    });
    const request = (method, params = {}) => new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: {
            'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
            'io.modelcontextprotocol/clientCapabilities': {},
        } } })}\n`);
    });
    async function call(name, args) {
        const response = await request('tools/call', { name, arguments: args });
        const result = response.result;
        const text = result?.content?.[0]?.text ?? '';
        if (!result || result.isError) throw new Error(`${name} failed: ${result?.content?.map((part) => part.text).join('\n') || JSON.stringify(response.error)}`);
        let parsed = null;
        try { parsed = JSON.parse(text); } catch {}
        return { text, json: parsed, readHandle: result.readHandle ?? parsed?.readHandle };
    }
    return { request, call, close: () => runtime.close() };
}
