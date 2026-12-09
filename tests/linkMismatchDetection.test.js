// Issue #117: readDocument's markdown output silently showed a CORRECT-looking
// display text for a link whose actual target had drifted (a mistyped domain,
// or an autolink boundary landing mid-word after a live edit). Every readable
// surface — markdown, format='text', the doc itself — agreed with the wrong
// answer, so nothing about reading the document caught it.
//
// detectLinkMismatches (dist/markdown-transformer/docsToMarkdown.js) is the
// detector: it flags a link ONLY when its own display text independently
// looks like an email address or a URL, so an ordinary prose link ("click
// here", "our pricing page") is never flagged regardless of what it points to.
import { describe, expect, it } from '@jest/globals';
import { detectLinkMismatches } from '../dist/markdown-transformer/docsToMarkdown.js';

const run = (content, textStyle) => ({ textRun: { content, ...(textStyle ? { textStyle } : {}) } });
const linkRun = (content, url) => run(content, { link: { url } });
const para = (elements) => ({ paragraph: { elements } });

const finding = (displayText, targetUrl, precedingWord = null) => ({ displayText, targetUrl, precedingWord });

describe('detectLinkMismatches (#117)', () => {
    it.each([
        ['flags case 1 from the issue: a correct-looking email pointing at a typo domain',
            [para([
                run('Contact: '),
                linkRun('tyler@rolltackventures.com', 'mailto:tyler@rolltrackventures.com'),
                run('\n'),
            ])],
            [finding('tyler@rolltackventures.com', 'mailto:tyler@rolltrackventures.com')]],
        // The mailto target matches the display email exactly here — the bug
        // in case 2 is the DISPLAY TEXT itself losing "Fred." to the wrong
        // side of the link boundary, which the mailto-vs-display compare
        // alone cannot see. The boundary-break heuristic is what catches it.
        ['flags case 2 from the issue and names the boundary-break token',
            [para([run('Fortitude Fund Fred.'), linkRun('nash@yahoo.com', 'mailto:nash@yahoo.com'), run('\n')])],
            [finding('nash@yahoo.com', 'mailto:nash@yahoo.com', 'Fred.')]],
        ['flags a mismatched mailto even when the display text is boundary-clean',
            [para([run('Email '), linkRun('me@example.com', 'mailto:someoneelse@example.com'), run(' now.\n')])],
            [finding('me@example.com', 'mailto:someoneelse@example.com')]],
        ['flags a mismatched bare domain (no scheme) with a recognized TLD',
            [para([linkRun('rolltackventures.com', 'https://rolltrackventures.com/'), run('\n')])],
            [finding('rolltackventures.com', 'https://rolltrackventures.com/')]],
        ['flags a genuinely mismatched scheme-qualified URL',
            [para([linkRun('https://example.com/pricing', 'https://example.com/checkout'), run('\n')])],
            [finding('https://example.com/pricing', 'https://example.com/checkout')]],
        ['scans links inside table cells',
            [{ table: { tableRows: [{ tableCells: [{ content: [para([linkRun('a@b.com', 'mailto:c@d.com'), run('\n')])] }] }] } }],
            [finding('a@b.com', 'mailto:c@d.com')]],
        // "Prefix." lives in the PREVIOUS paragraph — it must not be reported
        // as touching this link, which starts its own paragraph clean.
        ['resets the preceding-word tracker at each new paragraph',
            [para([run('Prefix.')]), para([linkRun('a@b.com', 'mailto:c@d.com'), run('\n')])],
            [finding('a@b.com', 'mailto:c@d.com')]],
    ])('%s', (_name, bodyContent, expected) => {
        expect(detectLinkMismatches(bodyContent)).toEqual(expected);
    });

    it.each([
        ['a correctly matched mailto link',
            [para([linkRun('tyler@rolltackventures.com', 'mailto:tyler@rolltackventures.com'), run('\n')])]],
        ['a matched mailto link even with different case/whitespace',
            [para([linkRun('Tyler@RollTackVentures.com', 'mailto:tyler@rolltackventures.com'), run('\n')])]],
        ['ordinary prose link text, no matter the target', [
            para([linkRun('click here', 'https://totally-unrelated.example/x'), run('\n')]),
            para([linkRun('our pricing page', 'https://example.com/pricing'), run('\n')]),
        ]],
        ['a bare-domain-looking word with no recognized TLD (e.g. "Node.js")',
            [para([linkRun('Node.js', 'https://nodejs.org/docs'), run('\n')])]],
        ['a matched URL that merely differs by scheme, www, or trailing slash',
            [para([linkRun('https://example.com', 'http://www.example.com/'), run('\n')])]],
        ['a document with no links', [para([run('Plain text, no links at all.\n')])]],
        ['missing bodyContent', undefined],
        ['empty bodyContent', []],
    ])('does not flag %s', (_name, bodyContent) => {
        expect(detectLinkMismatches(bodyContent)).toEqual([]);
    });
});
