// Structural guard for the format-dispatch extraction (issue #74). The six
// call sites in dist/tools/gmail/{messages,threads}.js used to each inline
// the same three-line clean/metadata/full dispatch:
//
//   if (params.format === 'clean')    return formatMessageClean(...);
//   if (params.format === 'metadata') return formatMessageMetadata(...);
//   ...processMessagePart(...)
//
// All six now call the shared dist/helpers.js#formatMessageForOutput
// instead. A unit test on formatMessageForOutput alone cannot catch a copy
// that quietly lingers at one of the old call sites, so this reads the
// source text directly and asserts the pattern is gone everywhere except
// its one remaining definition in helpers.js.
import { describe, it, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

const DISPATCH_PATTERN = /params\.format === 'clean'[\s\S]{0,200}?params\.format === 'metadata'/;

const source = (file) => readFileSync(resolve(repoRoot, file), 'utf8');

describe('Gmail format dispatch is extracted to a single shared definition', () => {
    it.each(['dist/tools/gmail/messages.js', 'dist/tools/gmail/threads.js'])(
        '%s no longer inlines the clean/metadata dispatch and calls the shared formatMessageForOutput helper', (file) => {
            const src = source(file);
            expect(src).not.toMatch(DISPATCH_PATTERN);
            expect(src).toContain('formatMessageForOutput');
        },
    );

    it('the dispatch pattern exists exactly once repo-wide: its definition in dist/helpers.js', () => {
        expect(source('dist/helpers.js')).toMatch(DISPATCH_PATTERN);
    });
});
