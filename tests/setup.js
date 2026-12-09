// Jest global setup — polyfill globals that undici/googleapis expect.
// Node 20+ has File globally, but some CI environments or older
// patch versions may not expose it in the Jest VM context.
import { Blob } from 'node:buffer';
import { ReadableStream, WritableStream, TransformStream } from 'node:stream/web';

import { afterAll, beforeAll, beforeEach } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Set private defaults before importing modules that snapshot their config paths.
const suiteRoot = mkdtempSync(join(tmpdir(), 'gtm-jest-'));
for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) process.env[key] = join(suiteRoot, key);
const requireIsolatedCodexHome = () => { if (!process.env.CODEX_HOME) throw new Error('Tests require isolated CODEX_HOME'); };
// Jest skips beforeEach for test.concurrent, so beforeAll covers those suites.
beforeAll(requireIsolatedCodexHome);
beforeEach(requireIsolatedCodexHome);
process.env.XDG_CONFIG_HOME = join(suiteRoot, 'config');
process.env.GOOGLE_MCP_WORKSPACE_DIR = join(suiteRoot, 'workspace');
delete process.env.GOOGLE_MCP_LOG_FILE;
delete process.env.GOOGLE_MCP_JSONL_FILE;
delete process.env.GOOGLE_MCP_PROFILE;
afterAll(() => rmSync(suiteRoot, { recursive: true, force: true, maxRetries: 3 }));

if (typeof globalThis.File === 'undefined') {
    // Minimal File polyfill (extends Blob with name + lastModified)
    globalThis.File = class File extends Blob {
        constructor(chunks, name, opts) {
            super(chunks, opts);
            this.name = name;
            this.lastModified = opts?.lastModified ?? Date.now();
        }
    };
}

if (typeof globalThis.ReadableStream === 'undefined') {
    globalThis.ReadableStream = ReadableStream;
}
if (typeof globalThis.WritableStream === 'undefined') {
    globalThis.WritableStream = WritableStream;
}
if (typeof globalThis.TransformStream === 'undefined') {
    globalThis.TransformStream = TransformStream;
}
