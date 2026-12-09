// Tests for Unicode text normalization in findTextRange (issue #11).
import { describe, it, expect } from '@jest/globals';

// normalizeForSearch and normalizeWithPositionMap in dist/googleDocsApiHelpers.js
// are not exported, so this suite tests an inline copy of them. It imports no
// production module: a change to the real map will not fail these tests.

// --- Inline copies of the normalization logic for direct unit testing ---
const NORMALIZE_MAP = {
    '\u2018': "'", '\u2019': "'", '\u201A': "'", '\u201B': "'", '\u2032': "'", '\u2035': "'",
    '\u201C': '"', '\u201D': '"', '\u201E': '"', '\u201F': '"', '\u2033': '"', '\u2036': '"',
    '\u2014': '--',
    '\u2013': '-',
    '\u2026': '...',
    '\u00A0': ' ',
    '\u000B': '\n',
};

function normalizeForSearch(text) {
    let result = '';
    for (let i = 0; i < text.length; i++) {
        const replacement = NORMALIZE_MAP[text[i]];
        result += replacement ?? text[i];
    }
    return result;
}

function normalizeWithPositionMap(text) {
    let normalized = '';
    const posMap = [];
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const replacement = NORMALIZE_MAP[ch];
        if (replacement) {
            for (let j = 0; j < replacement.length; j++) {
                posMap.push(i);
                normalized += replacement[j];
            }
        } else {
            posMap.push(i);
            normalized += ch;
        }
    }
    posMap.push(text.length);
    return { normalized, posMap };
}

// ---------------------------------------------------------------------------
// normalizeForSearch
// ---------------------------------------------------------------------------
describe('normalizeForSearch', () => {
    it.each([
        ['smart single quotes to straight', '\u2018hello\u2019', "'hello'"],
        ['smart double quotes to straight', '\u201Chello\u201D', '"hello"'],
        ['em dash to double hyphen', 'word\u2014word', 'word--word'],
        ['en dash to single hyphen', 'word\u2013word', 'word-word'],
        ['ellipsis to three dots', 'wait\u2026', 'wait...'],
        ['non-breaking space to regular space', 'hello\u00A0world', 'hello world'],
        ['vertical tab to newline', 'line1\u000Bline2', 'line1\nline2'],
        ['ASCII text unchanged', 'Hello, world! "quoted"', 'Hello, world! "quoted"'],
        ['an empty string unchanged', '', ''],
        ['multiple special chars in sequence', '\u201C\u2014\u201D', '"--"'],
    ])('converts %s', (_label, input, expected) => {
        expect(normalizeForSearch(input)).toBe(expected);
    });
});

// ---------------------------------------------------------------------------
// normalizeWithPositionMap
// ---------------------------------------------------------------------------
describe('normalizeWithPositionMap', () => {
    // Each posMap entry is the original index of that normalized character,
    // plus a trailing sentinel equal to the original text length.
    it.each([
        ['an identity map for ASCII text', 'abc', 'abc', [0, 1, 2, 3]],
        // a(0) —(1) b(2) -> a(→0) -(→1) -(→1) b(→2) sentinel(→3)
        ['an em dash expansion', 'a\u2014b', 'a--b', [0, 1, 1, 2, 3]],
        // a(0) …(1) b(2) -> a(→0) .(→1) .(→1) .(→1) b(→2) sentinel(→3)
        ['an ellipsis expansion', 'a\u2026b', 'a...b', [0, 1, 1, 1, 2, 3]],
        // Same length, 1:1 mapping.
        ['single-char replacements', '\u2018x\u2019', "'x'", [0, 1, 2, 3]],
        ['an empty string (just the sentinel)', '', '', [0]],
        ['the sentinel at the text length', 'hello', 'hello', [0, 1, 2, 3, 4, 5]],
    ])('maps %s', (_label, text, normalized, posMap) => {
        expect(normalizeWithPositionMap(text)).toEqual({ normalized, posMap });
    });
});

// ---------------------------------------------------------------------------
// Integration: verify normalized matching finds text that exact match misses,
// and that matched positions map back to the original text.
// ---------------------------------------------------------------------------
describe('normalized search integration', () => {
    it.each([
        ['smart quotes when searching with straight quotes', 'He said \u201CHello\u201D to everyone', 'He said "Hello" to everyone', -1],
        ['an em dash when searching with double hyphen', 'do not pitch general audit \u2014 again', 'do not pitch general audit -- again', -1],
        ['non-breaking spaces', 'value\u00A0=\u00A010', 'value = 10', -1],
        // Exact match still works for ASCII text.
        ['plain ASCII', 'Hello World', 'Hello World', 0],
        ['a word between em dashes', 'before\u2014word\u2014after', 'word', 7],
        // "a--word--b" (original "a—word—b"): "a--" is 3 normalized chars.
        ['a word after an em dash expansion', 'a\u2014word\u2014b', 'word', 2],
    ])('finds text with %s and maps it back to the original', (_label, docText, search, exactIndex) => {
        expect(docText.indexOf(search)).toBe(exactIndex);

        const { normalized, posMap } = normalizeWithPositionMap(docText);
        const normSearch = normalizeForSearch(search);
        const idx = normalized.indexOf(normSearch);
        expect(idx).toBeGreaterThanOrEqual(0);
        expect(docText.slice(posMap[idx], posMap[idx + normSearch.length])).toBe(exactIndex === -1 ? docText : search);
    });

    it('locates the match at normalized index 3 after an em dash expansion', () => {
        expect(normalizeWithPositionMap('a\u2014word\u2014b').normalized.indexOf('word')).toBe(3);
    });
});
