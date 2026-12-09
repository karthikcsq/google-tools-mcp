// Contract tests for package.json scripts and executable entry point.
// The `start` script and `bin` entry are the one executable contract this
// repo exposes for running the hand-edited dist/ source directly, so pin
// their values and confirm the referenced file actually exists.
import { describe, it, expect, beforeAll } from '@jest/globals';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

describe('package.json scripts', () => {
    let pkg;
    beforeAll(() => {
        pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
    });

    // Pinning both exact values also pins that they resolve to the same file.
    it('runs one dist entry point from both the start script and the bin entry, and that file exists', () => {
        expect(pkg.scripts.start).toBe('node dist/index.js');
        expect(pkg.bin['google-tools-mcp']).toBe('dist/index.js');
        expect(existsSync(resolve(repoRoot, 'dist/index.js'))).toBe(true);
    });
});
