#!/usr/bin/env node
// Thin command-line wrapper for the packaged stdio candidate probe.
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { probeStdioCandidate } from '../dist/service/probeCandidate.js';

function usage() {
    return 'Usage: node scripts/probe-candidate.mjs --entry <absolute-or-relative-path>\n';
}

function entryFrom(argv) {
    const index = argv.indexOf('--entry');
    const value = index === -1 ? null : argv[index + 1];
    if (!value || value.startsWith('--') || argv.length !== 2) return null;
    return path.resolve(value);
}

async function main(argv) {
    const entrypoint = entryFrom(argv);
    if (!entrypoint) {
        process.stderr.write(usage());
        return 1;
    }
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-candidate-'));
    try {
        const result = await probeStdioCandidate({
            entrypoint,
            configDir: path.join(root, 'config'),
        });
        process.stdout.write(`${JSON.stringify(result)}\n`);
        return 0;
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`Candidate MCP probe failed: ${error.message}\n`);
    process.exitCode = 1;
});
