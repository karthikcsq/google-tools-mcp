// Size and duplication measurement for the runtime source (`dist/**/*.js`).
//
//   node scripts/code-stats.mjs                     totals, size by area, top duplicate holders
//   node scripts/code-stats.mjs --base <git-ref>    the same totals for <ref> and the difference
//   node scripts/code-stats.mjs --features          token cost of each removable feature area
//   node scripts/code-stats.mjs --files <path...>   totals for the named files only
//   node scripts/code-stats.mjs --clusters [n]      the n largest duplicated regions and their first copy
//
// A token is a JS identifier, number, string/template literal or punctuator; comments
// and whitespace are not tokens, so reformatting and comment edits do not move the
// numbers. "Code chars" is the summed length of all tokens (non-whitespace, non-comment
// characters). "Lines" counts non-blank lines that hold at least one token.
// Duplication: every 40-token window is hashed with literals normalized to S/N; a token
// counts as duplicated when it sits in the second or later copy of some window.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WINDOW = 40;
const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|[A-Za-z_$][\w$]*|\d[\w.]*|[^\s\w]/g;

// Each feature is a set of files (or directories) whose removal takes the feature away.
// The cost of a feature is the token count of those files; partial-file costs are listed
// separately in the PR that introduced this table because they need a hand-picked range.
const FEATURES = {
    'Docs tools': ['dist/tools/docs'],
    'Docs markdown conversion': ['dist/markdown-transformer'],
    'Docs read-handle runtime (HTTP-safe guards, range precision)': ['dist/readHandles.js', 'dist/docsHandles.js', 'dist/handleRuntime.js', 'dist/docsChangePrecision.js', 'dist/docsRevisionProjection.js', 'dist/docsCollateral.js'],
    'Sheets tools': ['dist/tools/sheets', 'dist/googleSheetsApiHelpers.js'],
    'Sheets/Drive resource handles': ['dist/resourceHandles.js'],
    'Drive tools': ['dist/tools/drive'],
    'Gmail tools': ['dist/tools/gmail'],
    'Slides tools': ['dist/tools/slides'],
    'Calendar tools': ['dist/tools/calendar'],
    'Forms tools': ['dist/tools/forms'],
    'Tasks tools': ['dist/tools/tasks'],
    'Contacts tools': ['dist/tools/contacts'],
    'Maps tools': ['dist/tools/maps'],
    'Extras (Apps Script, Docs/Drive utilities)': ['dist/tools/extras'],
    'Legacy snake_case aliases': ['dist/tools/legacyAliases.js'],
    'HTTP transport': ['dist/httpAuth.js', 'dist/httpClient.js', 'dist/httpLifecycle.js', 'dist/httpState.js'],
    'Interactive setup wizard': ['dist/setup.js', 'dist/setupInspect.js', 'dist/clientAdapters.js'],
    'Unattended setup service': ['dist/unattendedSetup.js', 'dist/service'],
    'Doctor': ['dist/doctor.js'],
    'Update check and update command': ['dist/updateCheck.js', 'dist/updateCommand.js'],
    'Per-method scope table': ['dist/googleMethodScopes.js'],
};

function tokensOf(text) {
    return (text.match(TOKEN) ?? []).filter(t => !t.startsWith('//') && !t.startsWith('/*'));
}

function codeLines(text) {
    const stripped = text.replace(TOKEN, t => t.startsWith('//') || t.startsWith('/*') ? t.replace(/[^\n]/g, ' ') : t);
    return stripped.split('\n').filter(line => line.trim()).length;
}

function readTree(ref) {
    if (!ref) {
        const files = [];
        (function walk(dir) {
            for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
                const path = `${dir}/${entry.name}`;
                if (entry.isDirectory()) walk(path);
                else if (/\.(js|mjs|cjs)$/.test(entry.name)) files.push(path);
            }
        })('dist');
        return files.sort().map(path => ({ path, text: readFileSync(join(ROOT, path), 'utf8') }));
    }
    const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 });
    return git('ls-tree', '-r', '--name-only', ref, 'dist').split('\n')
        .filter(path => /\.(js|mjs|cjs)$/.test(path))
        .sort()
        .map(path => ({ path, text: git('show', `${ref}:${path}`) }));
}

function measure(files) {
    const seen = new Map();
    const totals = { files: files.length, tokens: 0, codeChars: 0, lines: 0, stringChars: 0, dupTokens: 0 };
    const perFile = [];
    for (const { path, text } of files) {
        const tokens = tokensOf(text);
        const norm = tokens.map(t => /^['"`]/.test(t) ? 'S' : /^\d/.test(t) ? 'N' : t);
        const covered = new Uint8Array(tokens.length);
        const regions = [];
        for (let i = 0; i + WINDOW <= norm.length; i++) {
            const hash = createHash('md5').update(norm.slice(i, i + WINDOW).join(' ')).digest('hex');
            const first = seen.get(hash);
            if (first && !(first.path === path && Math.abs(first.i - i) < WINDOW)) {
                covered.fill(1, i, i + WINDOW);
                const last = regions.at(-1);
                if (last && i <= last.end) last.end = i + WINDOW;
                else regions.push({ start: i, end: i + WINDOW, first });
            } else if (!first) seen.set(hash, { path, i });
        }
        const dup = covered.reduce((a, b) => a + b, 0);
        const codeChars = tokens.reduce((n, t) => n + t.length, 0);
        totals.tokens += tokens.length;
        totals.codeChars += codeChars;
        totals.lines += codeLines(text);
        totals.stringChars += tokens.filter(t => /^['"`]/.test(t)).reduce((n, t) => n + t.length, 0);
        totals.dupTokens += dup;
        perFile.push({ path, tokens: tokens.length, codeChars, lines: codeLines(text), dup, regions, toks: tokens });
    }
    return { totals, perFile };
}

const pct = (part, whole) => `${(100 * part / whole).toFixed(1)}%`;
const pad = (value, width) => String(value).padStart(width);
function summary(label, t) {
    console.log(`${label}: ${t.files} files, ${t.tokens} tokens, ${t.codeChars} code chars, ${t.lines} lines`);
    console.log(`  string literals: ${t.stringChars} chars (${pct(t.stringChars, t.codeChars)} of code chars)`);
    console.log(`  duplicated tokens: ${t.dupTokens} (${pct(t.dupTokens, t.tokens)})`);
}
const inScope = (path, prefixes) => prefixes.some(prefix => path === prefix || path.startsWith(`${prefix}/`));

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        base: { type: 'string' },
        features: { type: 'boolean' },
        files: { type: 'boolean' },
        clusters: { type: 'boolean' },
    },
});

const current = measure(readTree());
const { totals, perFile } = current;

if (values.files) {
    const prefixes = positionals.map(p => p.replaceAll('\\', '/').replace(/\/$/, ''));
    const chosen = perFile.filter(f => inScope(f.path, prefixes));
    for (const f of chosen) console.log(`${f.path.padEnd(64)} ${pad(f.tokens, 6)} tok ${pad(f.codeChars, 7)} chars ${pad(f.lines, 5)} lines ${pad(f.dup, 5)} dup`);
    const sum = key => chosen.reduce((n, f) => n + f[key], 0);
    console.log(`total: ${chosen.length} files, ${sum('tokens')} tokens (${pct(sum('tokens'), totals.tokens)}), ${sum('codeChars')} code chars, ${sum('lines')} lines, ${sum('dup')} duplicated`);
} else if (values.features) {
    console.log(`${'feature'.padEnd(64)} ${pad('tokens', 7)} ${pad('share', 6)}`);
    for (const [name, prefixes] of Object.entries(FEATURES)) {
        const tokens = perFile.filter(f => inScope(f.path, prefixes)).reduce((n, f) => n + f.tokens, 0);
        console.log(`${name.padEnd(64)} ${pad(tokens, 7)} ${pad(pct(tokens, totals.tokens), 6)}`);
    }
    console.log(`total dist: ${totals.tokens} tokens; 2x target: ${Math.ceil(totals.tokens / 2)}`);
} else if (values.clusters) {
    const limit = Number(positionals[0] ?? 30);
    const regions = perFile.flatMap(f => f.regions.map(r => ({ path: f.path, ...r, size: r.end - r.start, preview: f.toks.slice(r.start, r.start + 12).join(' ') })));
    for (const r of regions.sort((a, b) => b.size - a.size).slice(0, limit)) {
        console.log(`${pad(r.size, 5)}  ${r.path}@${r.start}  ~  ${r.first.path}@${r.first.i}\n       ${r.preview}`);
    }
} else {
    summary('dist', totals);
    if (values.base) {
        const base = measure(readTree(values.base)).totals;
        summary(values.base, base);
        const delta = key => `${base[key] - totals[key]} (${pct(base[key] - totals[key], base[key])})`;
        console.log(`reduction: ${delta('tokens')} tokens, ${delta('codeChars')} code chars, ${delta('lines')} lines, ${delta('dupTokens')} duplicated tokens`);
    }
    const groups = new Map();
    for (const f of perFile) {
        const key = f.path.split('/').slice(0, 3).join('/');
        const g = groups.get(key) ?? { files: 0, tokens: 0 };
        g.files++;
        g.tokens += f.tokens;
        groups.set(key, g);
    }
    console.log('\nby area:');
    for (const [key, g] of [...groups].sort((a, b) => b[1].tokens - a[1].tokens).slice(0, 40)) {
        console.log(`  ${key.padEnd(48)} ${pad(g.files, 4)} files ${pad(g.tokens, 7)} tok ${pad(pct(g.tokens, totals.tokens), 6)}`);
    }
    console.log('\ntop files by duplicated tokens:');
    for (const f of [...perFile].sort((a, b) => b.dup - a.dup).slice(0, 25)) {
        console.log(`  ${f.path.padEnd(58)} ${pad(f.dup, 6)} / ${f.tokens}`);
    }
}
