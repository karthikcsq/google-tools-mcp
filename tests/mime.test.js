// Tests for dist/mime.js and the four Gmail message-building surfaces that
// route through it (issue #73, which subsumes #54).
//
// These are byte-level tests on purpose: the whole point of the change is what
// lands on the wire, so every assertion decodes the base64url `raw` field the
// tool actually sends and inspects the exact header bytes.
import { jest, describe, it, expect, beforeAll } from '@jest/globals';
import { simpleParser } from 'mailparser';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import {
    asciiFallbackParameter,
    assembleMultipart,
    assembleSinglePart,
    buildContentDispositionHeader,
    buildContentTypeHeader,
    encodeAddressList,
    encodeDisplayName,
    encodeEncodedWords,
    encodeHeaderValue,
    encodeParameter,
    foldHeader,
    makeBoundary,
    needsEncoding,
    normalizeBase64,
    qpEncodeBody,
    toBase64Url,
    validateMimeType,
    wrapBase64,
    HARD_LINE_LIMIT,
    SOFT_LINE_LIMIT,
} from '../dist/mime.js';
import { constructRawMessage, constructRawMessageWithAttachments } from '../dist/helpers.js';
import { isPublicError, getPublicErrorMessage } from '../dist/errors.js';

// ---------------------------------------------------------------------------
// Shared decoders. Nothing here reuses production code — a test that decodes
// with the same helper that encoded would prove nothing.
// ---------------------------------------------------------------------------

/** Decode an RFC 2047 encoded-word run back to the original text. */
const decodeEncodedWords = (value) => value
    // RFC 2047 §6.2: whitespace between two adjacent encoded-words is not
    // part of the value and is removed by the decoder.
    .replace(/\?=[ \t]+=\?/g, '?==?')
    .replace(/=\?UTF-8\?B\?([^?]*)\?=/gi, (_match, payload) => Buffer.from(payload, 'base64').toString('binary'))
    .replace(/[\s\S]*/, (text) => Buffer.from(text, 'binary').toString('utf8'));

/** RFC 5322 §2.2.3 unfolding: remove the CRLF, keep the WSP that follows. */
const unfold = (header) => header.replace(/\r\n(?=[ \t])/g, '');

/** Split a decoded raw message into its header block and body. */
const splitMessage = (raw) => {
    const decoded = Buffer.from(raw, 'base64url').toString('utf8');
    const separator = decoded.indexOf('\r\n\r\n');
    return {
        decoded,
        headerBlock: decoded.slice(0, separator),
        body: decoded.slice(separator + 4),
    };
};

/** Collect one logical header (first line plus its continuations). */
const logicalHeader = (headerBlock, name) => {
    const lines = headerBlock.split('\r\n');
    const start = lines.findIndex((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`));
    if (start === -1) return undefined;
    const collected = [lines[start]];
    for (let index = start + 1; lines[index]?.startsWith(' ') || lines[index]?.startsWith('\t'); index += 1) {
        collected.push(lines[index]);
    }
    return collected.join('\r\n');
};

/** Independent quoted-printable decoder (RFC 2045 §6.7). */
const qpDecode = (text) => {
    const joined = String(text).replace(/=\r\n/g, '');
    const octets = [];
    for (let index = 0; index < joined.length; index += 1) {
        const char = joined[index];
        if (char === '=' && /^[0-9A-F]{2}$/.test(joined.slice(index + 1, index + 3))) {
            octets.push(parseInt(joined.slice(index + 1, index + 3), 16));
            index += 2;
        } else {
            octets.push(...Buffer.from(char, 'utf8'));
        }
    }
    return Buffer.from(octets).toString('utf8');
};

/** Decode a full RFC 2231 parameter (with or without continuations). */
const decodeParameterValue = (headerValue, name) => {
    const sections = [];
    // The leading delimiter matters: without it, a search for "name" would also
    // match inside "filename*0*=".
    const parameter = new RegExp(`(?:^|[;\\s])${name}(?:\\*(\\d+))?(\\*)?=(?:UTF-8'')?(?:"((?:\\\\.|[^"])*)"|([^;\\r\\n]*))`, 'gi');
    for (const match of unfold(headerValue).matchAll(parameter)) {
        sections.push({
            index: match[1] === undefined ? 0 : Number(match[1]),
            extended: match[2] === '*',
            value: (match[3] ?? match[4]).replace(/\\\\([\\\\"])/g, '$1'),
        });
    }
    if (!sections.length) return undefined;
    sections.sort((left, right) => left.index - right.index);
    const percent = sections.map((section) => section.value).join('');
    if (!sections.some((section) => section.extended)) return percent;
    const octets = [];
    for (let index = 0; index < percent.length; index += 1) {
        if (percent[index] === '%') {
            octets.push(parseInt(percent.slice(index + 1, index + 3), 16));
            index += 2;
        } else {
            octets.push(percent.charCodeAt(index));
        }
    }
    return Buffer.from(octets).toString('utf8');
};

const octets = (value) => Buffer.byteLength(value, 'utf8');

/**
 * Gmail's draft parser prefers a bare filename parameter when one is present;
 * otherwise it reconstructs RFC 2231 continuations. Keep this deliberately
 * small and independent of the RFC 2231 decoder above so the multipart
 * regression proves which filename Gmail will expose after a draft round trip.
 */
const gmailDraftFilename = (headerBlock) => {
    const unfolded = unfold(headerBlock);
    const bare = unfolded.match(/(?:^|[;\s])filename="((?:\\.|[^"])*)"/i);
    if (bare) return bare[1].replace(/\\([\\"])/g, '$1');
    const sections = [];
    for (const match of unfolded.matchAll(/(?:^|[;\s])filename\*(?:(\d+)\*)?=(?:UTF-8'')?([^;\r\n]*)/gi)) {
        sections.push({ index: match[1] === undefined ? 0 : Number(match[1]), value: match[2] });
    }
    if (!sections.length) return undefined;
    const value = sections.sort((left, right) => left.index - right.index).map((section) => section.value).join('');
    const octets = [];
    for (let index = 0; index < value.length; index += 1) {
        if (value[index] === '%') {
            octets.push(parseInt(value.slice(index + 1, index + 3), 16));
            index += 2;
        } else {
            octets.push(value.charCodeAt(index));
        }
    }
    return Buffer.from(octets).toString('utf8');
};


/** Assert every physical CRLF line of `text` is within each octet limit. */
const expectLinesWithin = (text, ...limits) => {
    for (const line of text.split('\r\n')) {
        for (const limit of limits) expect(octets(line)).toBeLessThanOrEqual(limit);
    }
};

/** Decode one logical header of a decoded message back to readable text. */
const decodedHeader = (headerBlock, name) => decodeEncodedWords(unfold(logicalHeader(headerBlock, name)));

/** Split a multipart message on the boundary its header block declares. */
const mimeParts = (decoded, headerBlock = decoded) => decoded.split(`--${headerBlock.match(/boundary="([^"]+)"/)[1]}`);

/** Assert a part's base64 payload is wrapped at 76 and decodes to `expected`. */
const expectWrappedBase64 = (part, expected) => {
    const payloadLines = part.split('\r\n\r\n')[1].trim().split('\r\n');
    expect(payloadLines.length).toBeGreaterThan(1);
    for (const line of payloadLines) expect(line.length).toBeLessThanOrEqual(76);
    expect(Buffer.from(payloadLines.join(''), 'base64').equals(expected)).toBe(true);
    return payloadLines.join('\r\n');
};

const thrownBy = (fn) => {
    try {
        fn();
    } catch (error) {
        return error;
    }
    throw new Error('expected the call to throw');
};

const PLAIN_QP_HEADERS = [
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: quoted-printable',
    'MIME-Version: 1.0',
];

// ---------------------------------------------------------------------------
// RFC 2047 encoded-words
// ---------------------------------------------------------------------------
describe('RFC 2047 encoded-words', () => {
    it.each([
        ['a printable-ASCII header value', 'Quarterly report (Q3) - draft #2'],
        ['an already-encoded caller value (it is pure ASCII)', '=?UTF-8?B?5pel?='],
    ])('leaves %s byte-identical', (_label, value) => {
        expect(needsEncoding(value)).toBe(false);
        expect(encodeHeaderValue(value)).toBe(value);
    });

    // The CJK row is the exact case the old code could not handle: no
    // whitespace anywhere, so foldHeader alone had no legal fold point and
    // shipped one enormous line. Encoding first turns it into space-separated
    // encoded-words.
    it.each([
        ['an overlong whitespace-free ASCII subject', 'A'.repeat(1000)],
        ['a wordless CJK subject', '日本語'.repeat(400)],
        ['a wordless emoji subject', '😀'.repeat(300)],
    ])('folds %s into encoded-words inside the 78/998-octet limits without changing its decoded value', (_label, subject) => {
        const encoded = encodeHeaderValue(subject);
        const folded = foldHeader('Subject', encoded);
        const lines = folded.split('\r\n');

        expect(encoded).toMatch(/^=\?UTF-8\?B\?/);
        expect(lines.length).toBeGreaterThan(1);
        expect(lines.slice(1).every((line) => line.startsWith(' '))).toBe(true);
        expectLinesWithin(folded, SOFT_LINE_LIMIT, HARD_LINE_LIMIT);
        expect(decodeEncodedWords(unfold(folded))).toBe(`Subject: ${subject}`);
    });

    it('emits base64 encoded-words no longer than the 75-character RFC 2047 ceiling', () => {
        const encoded = encodeEncodedWords('件名'.repeat(200));
        const words = encoded.split(' ');
        expect(words.length).toBeGreaterThan(1);
        for (const word of words) {
            expect(word.startsWith('=?UTF-8?B?')).toBe(true);
            expect(word.endsWith('?=')).toBe(true);
            expect(word.length).toBeLessThanOrEqual(75);
        }
    });

    it('never splits a multi-byte character across two encoded-words', () => {
        // 45 source octets per word divides evenly by 3-octet CJK but not by
        // the 4-octet emoji below, so both cases exercise a boundary.
        for (const glyph of ['漢', '😀']) {
            const encoded = encodeEncodedWords(glyph.repeat(120));
            for (const word of encoded.split(' ')) {
                const payload = word.slice('=?UTF-8?B?'.length, -2);
                const text = Buffer.from(payload, 'base64').toString('utf8');
                expect(text).not.toContain('�');
                expect([...text].every((character) => character === glyph)).toBe(true);
            }
            expect(decodeEncodedWords(encoded)).toBe(glyph.repeat(120));
        }
    });

    it.each([
        ['never splits a surrogate pair', encodeEncodedWords, '𝔘𝔫𝔦𝔠𝔬𝔡𝔢'.repeat(20)],
        ['round-trips mixed ASCII and Unicode text exactly', encodeHeaderValue, 'Re: 会議 notes for 2026-08-20 — draft ✅'],
    ])('%s', (_label, encode, text) => {
        expect(decodeEncodedWords(encode(text))).toBe(text);
    });
});

// ---------------------------------------------------------------------------
// Address display names
// ---------------------------------------------------------------------------
describe('address display names', () => {
    it.each([
        ['Éloïse Müller <eloise@example.com>', 'Éloïse Müller <eloise@example.com>'],
        // A quoted-string wrapper is stripped before encoding, so the quotes are
        // not in the decoded name.
        ['"Ünal, Ayşe" <ayse@example.com>', 'Ünal, Ayşe <ayse@example.com>'],
    ])('encodes the display name of %p and never touches the addr-spec', (address, decoded) => {
        const encoded = encodeDisplayName(address);
        expect(encoded).toMatch(/^=\?UTF-8\?B\?/);
        expect(encoded.endsWith(decoded.slice(decoded.indexOf(' <')))).toBe(true);
        expect(decodeEncodedWords(encoded)).toBe(decoded);
    });

    it.each([
        ['an ASCII display name', 'Alice Smith <alice@example.com>'],
        ['a bare addr-spec', 'alice@example.com'],
        // RFC 2047 §5 forbids encoded-words inside an addr-spec.
        ['an internationalized addr-spec', '日本@example.com'],
        // Unsupported RFC 5322 shapes pass through rather than being corrupted.
        ['a group', 'Team: alice@example.com, bob@example.com;'],
        ['a quoted name containing a bracket', '"Wei <the boss>" <wei@example.com>'],
        ['a bare angle-addr', '<alice@example.com>'],
    ])('leaves %s unchanged', (_label, address) => {
        expect(encodeDisplayName(address)).toBe(address);
    });

    it('encodes an overlong ASCII display name so recipient header lines stay legal', () => {
        const name = 'A'.repeat(1000);
        const address = `${name} <alice@example.com>`;
        const encoded = encodeDisplayName(address);

        expect(encoded).toMatch(/^=\?UTF-8\?B\?/);
        for (const headerName of ['To', 'Cc', 'Bcc']) {
            const folded = foldHeader(headerName, encoded);
            expectLinesWithin(folded, HARD_LINE_LIMIT);
            expect(decodeEncodedWords(unfold(folded))).toBe(`${headerName}: ${address}`);
        }
    });

    it('joins an address list with ", " and drops blank entries', () => {
        expect(encodeAddressList(['a@x.com', '', 'B <b@x.com>'])).toBe('a@x.com, B <b@x.com>');
    });
});

// ---------------------------------------------------------------------------
// Media type validation
// ---------------------------------------------------------------------------
describe('mimeType validation', () => {
    it.each([
        ['text/plain', 'text/plain'],
        ['application/pdf', 'application/pdf'],
        [' application/vnd.ms-excel ', 'application/vnd.ms-excel'],
    ])('accepts the well-formed RFC 2045 media type %p', (input, expected) => {
        expect(validateMimeType(input)).toBe(expected);
    });

    it.each([
        // Header-injection payloads smuggled through mimeType.
        'text/plain\r\nBcc: attacker@example.com',
        'text/plain\nX-Evil: 1',
        // Empty and non-token values.
        '', '   ', 'text', 'text/', '/plain', 'text/plain; name="x"', 'text plain', undefined, null,
    ])('rejects %p', (bad) => {
        expect(() => validateMimeType(bad)).toThrow();
    });

    it('throws a public error whose fixed message never echoes the rejected value', () => {
        const thrown = thrownBy(() => validateMimeType('text/plain\r\nBcc: attacker@example.com'));
        expect(isPublicError(thrown)).toBe(true);
        const message = getPublicErrorMessage(thrown);
        expect(message).not.toContain('attacker@example.com');
        expect(message).not.toContain('\r');
        expect(message).toContain('RFC 2045');
    });

    // 'A' and 'A=' are impossible base64 quantum lengths.
    it.each(['not!!valid$$', '%%%', 'A', 'A='])('rejects invalid base64 attachment data %p without exposing it', (invalid) => {
        const thrown = thrownBy(() => normalizeBase64(invalid));
        expect(isPublicError(thrown)).toBe(true);
        expect(getPublicErrorMessage(thrown)).not.toContain(invalid);
    });

    it.each([
        ['base64url', '--__', '++//'],
        ['whitespace-wrapped base64', 'QUJD\r\nREVG', 'QUJDREVG'],
        ['valid already-padded base64', 'AQI=', 'AQI='],
        // Omitted base64url padding is restored, preserving the original bytes.
        ['unpadded 1-byte base64url', Buffer.from([1]).toString('base64url'), Buffer.from([1]).toString('base64')],
        ['unpadded 2-byte base64url', Buffer.from([1, 2]).toString('base64url'), Buffer.from([1, 2]).toString('base64')],
    ])('normalizes %s to canonical base64', (_label, input, expected) => {
        expect(normalizeBase64(input)).toBe(expected);
    });
});

describe('header folding', () => {
    it('preserves a multi-space run exactly when folding before it', () => {
        const value = `${'A'.repeat(65)}${' '.repeat(5)}${'B'.repeat(10)}`;
        const folded = foldHeader('Subject', value);

        expect(folded).toBe(`Subject: ${'A'.repeat(65)}\r\n${' '.repeat(5)}${'B'.repeat(10)}`);
        expect(unfold(folded)).toBe(`Subject: ${value}`);
    });

    it('keeps a long whitespace run with its following token out of a blank physical line', async () => {
        const subject = `abc${' '.repeat(100)}def`;
        const folded = foldHeader('Subject', subject);
        const raw = await constructRawMessage(null, { to: ['a@b.com'], subject, body: 'body' });
        const { headerBlock, body } = splitMessage(raw);

        expect(folded.split('\r\n')).not.toContain('');
        expect(unfold(folded)).toBe(`Subject: ${subject}`);
        expect(unfold(logicalHeader(headerBlock, 'Subject'))).toBe(`Subject: ${subject}`);
        for (const header of PLAIN_QP_HEADERS) expect(headerBlock).toContain(header);
        expect(body).toBe('body');
    });

    it('does not emit an empty line when one whitespace byte precedes a long continuation token', () => {
        const value = `${'A'.repeat(69)} ${'B'.repeat(78)}`;
        const folded = foldHeader('Subject', value);

        expect(folded.split('\r\n')).not.toContain('');
        expect(unfold(folded)).toBe(`Subject: ${value}`);
        expectLinesWithin(folded, HARD_LINE_LIMIT);
    });

    it.each([
        ' leading whitespace',
        'trailing whitespace ',
        ...[1, 2, 78, 100, 999].map((count) => `left${' '.repeat(count)}right`),
        'left\t\tright',
        '\t'.repeat(100),
        ' '.repeat(999),
        'A'.repeat(1200),
        'A'.repeat(SOFT_LINE_LIMIT - octets('Subject: ')),
    ])('keeps adversarial whitespace and encoded unbreakable value %p fold-safe', (value) => {
        const encoded = encodeHeaderValue(value);
        const folded = foldHeader('Subject', encoded);

        expect(folded.split('\r\n')).not.toContain('');
        expectLinesWithin(folded, HARD_LINE_LIMIT);
        expect(unfold(folded)).toBe(`Subject: ${encoded}`);
        expect(decodeEncodedWords(unfold(folded))).toBe(`Subject: ${value}`);
    });
});

// ---------------------------------------------------------------------------
// RFC 2231 parameters
// ---------------------------------------------------------------------------
describe('RFC 2231 / RFC 6266 parameters', () => {
    it('round-trips a long French and Japanese filename through an assembled multipart attachment as Gmail reads it', () => {
        const filename = `Présentation-du-partenariat-東京-会社-日本語-${'très-long-'.repeat(10)}2026.pdf`;
        const raw = assembleMultipart(['To: a@b.com'], 'See attached', false, [{
            filename,
            mimeType: 'application/pdf',
            base64Data: Buffer.from('attachment bytes').toString('base64'),
        }]);
        const attachmentHeaderBlock = mimeParts(raw)[2].split('\r\n\r\n')[0];

        expect(gmailDraftFilename(attachmentHeaderBlock)).toBe(filename);
        expectLinesWithin(attachmentHeaderBlock, HARD_LINE_LIMIT);
    });

    it('emits only the quoted form for a short, plain ASCII filename', () => {
        expect(encodeParameter('filename', 'report.pdf')).toEqual(['filename="report.pdf"']);
        expect(buildContentTypeHeader('application/pdf', 'report.pdf'))
            .toBe('Content-Type: application/pdf; name="report.pdf"');
        expect(buildContentDispositionHeader('attachment', 'report.pdf'))
            .toBe('Content-Disposition: attachment; filename="report.pdf"');
    });

    // `present` is matched on the wire form, `absent` on the unfolded form.
    it.each([
        ['a Unicode filename via filename*', '添付_Q3_✅.pdf', ["filename*=UTF-8''"], ['filename="'], [HARD_LINE_LIMIT]],
        ['a long filename via numbered continuations', `${'très-long-nom-de-fichier-'.repeat(12)}final.pdf`,
            ["filename*0*=UTF-8''", 'filename*1*='], [], [SOFT_LINE_LIMIT, HARD_LINE_LIMIT]],
        ['a long pure-ASCII filename via unencoded continuations', `${'quarterly-partnership-presentation-'.repeat(4)}2026.pdf`,
            ['filename*0='], ["UTF-8''", '%'], [HARD_LINE_LIMIT]],
        ['a filename containing a quote and semicolon', 'proposal; final "review".pdf', [], [], [HARD_LINE_LIMIT]],
    ])('round-trips %s exactly within the line limits', (_label, filename, present, absent, limits) => {
        const header = buildContentDispositionHeader('attachment', filename);
        for (const text of present) expect(header).toContain(text);
        for (const text of absent) expect(unfold(header)).not.toContain(text);
        expectLinesWithin(header, ...limits);
        expect(decodeParameterValue(header, 'filename')).toBe(filename);
    });

    it('never splits a percent triplet across two continuations', () => {
        const header = buildContentDispositionHeader('attachment', '報告書'.repeat(40) + '.pdf');
        const sections = [...unfold(header).matchAll(/filename\*\d+\*=(?:UTF-8'')?([^;\r\n]*)/g)];
        expect(sections.length).toBeGreaterThan(1);
        for (const match of sections) {
            // A section that ended mid-triplet would leave a trailing '%' or
            // '%X', or start with an orphaned hex pair.
            expect(match[1]).not.toMatch(/%[0-9A-F]?$/);
            expect((match[1].match(/%/g) || []).length * 3).toBeLessThanOrEqual(match[1].length + 2);
        }
        expect(decodeParameterValue(header, 'filename')).toBe('報告書'.repeat(40) + '.pdf');
    });

    it('neutralizes quotes, backslashes, CR and LF in the ASCII fallback', () => {
        const fallback = asciiFallbackParameter('evil"name\\with\r\nbreaks.pdf');
        expect(fallback).not.toContain('\r');
        expect(fallback).not.toContain('\n');
        expect(fallback).toContain('\\"');
        expect(fallback).toContain('\\\\');
    });

    it('caps the ASCII fallback while preserving the extension, so it can never be an over-length token', () => {
        const fallback = asciiFallbackParameter(`${'a'.repeat(400)}.pdf`);
        expect(fallback.length).toBeLessThanOrEqual(64);
        expect(fallback.endsWith('.pdf')).toBe(true);
    });

    it('falls back to a usable name when the whole filename sanitizes away', () => {
        expect(asciiFallbackParameter('\r\n')).toBe('attachment');
    });

    it('header injection through a filename produces no new header (issue #54 regression)', () => {
        const filename = 'evil"\r\nBcc: attacker@example.com.pdf';
        const contentType = buildContentTypeHeader('application/pdf', filename);
        const disposition = buildContentDispositionHeader('attachment', filename);
        for (const header of [contentType, disposition]) {
            // Any CRLF that survives must be a fold (CRLF + WSP), never the
            // start of a new header field.
            for (const line of header.split('\r\n').slice(1)) {
                expect(/^[ \t]/.test(line)).toBe(true);
            }
            expect(unfold(header)).not.toMatch(/\r|\n/);
            expect(unfold(header).toLowerCase()).not.toMatch(/(^|\r\n)bcc:/);
        }
        // And the real filename still survives intact in the extended form, CRLF
        // and all — percent-encoded as %0D%0A, so it can never be a line break
        // on the wire but still decodes back to exactly what the caller passed.
        expect(unfold(disposition)).toContain('%0D%0A');
        expect(decodeParameterValue(disposition, 'filename')).toBe(filename);
    });
});

// ---------------------------------------------------------------------------
// Quoted-printable
// ---------------------------------------------------------------------------
describe('quoted-printable bodies', () => {
    it.each([
        // 8-bit octets, "=", control bytes, and trailing whitespace are escaped.
        ['héllo', 'h=C3=A9llo'],
        ['a = b', 'a =3D b'],
        ['trailing space ', 'trailing space=20'],
        ['trailing tab\t', 'trailing tab=09'],
        ['bell\u0007here', 'bell=07here'],
        // CR-only, CRLF and LF input all become CRLF hard breaks.
        ['a\rb', 'a\r\nb'],
        ['a\r\nb', 'a\r\nb'],
        ['a\nb', 'a\r\nb'],
        // Empty lines are preserved.
        ['one\n\ntwo', 'one\r\n\r\ntwo'],
    ])('encodes %p as %p', (input, expected) => {
        expect(qpEncodeBody(input)).toBe(expected);
    });

    it('keeps every physical line within 76 characters counting the soft-break "="', () => {
        expectLinesWithin(qpEncodeBody(`${'x'.repeat(500)}\n${'é'.repeat(300)}\n${'='.repeat(120)}`), 76);
    });

    it('never ends a physical line with unescaped whitespace', () => {
        const body = `${'word '.repeat(60)}end`;
        for (const line of qpEncodeBody(body).split('\r\n')) {
            expect(/[ \t]$/.test(line.replace(/=$/, ''))).toBe(false);
        }
    });

    it.each([
        'Plain ASCII body.',
        'héllo wörld — em dash, ✅ emoji, 日本語',
        'a = b; c == d',
        `${'long line without any spaces '.repeat(20)}`,
        '<p>HTML <b>bödy</b> with a very long attribute string ' + 'z'.repeat(300) + '</p>',
        'trailing space \nand a tab\t\nplus a blank line\n\ndone',
    ])('decodes byte-identically for text and HTML body %#', (source) => {
        expect(qpDecode(qpEncodeBody(source))).toBe(source.replace(/\r\n?/g, '\n').replace(/\n/g, '\r\n'));
    });
});

// ---------------------------------------------------------------------------
// Base64 wrapping and boundaries
// ---------------------------------------------------------------------------
describe('base64 wrapping', () => {
    it('wraps at 76 characters per RFC 2045 §6.8', () => {
        const data = Buffer.from('x'.repeat(1000)).toString('base64');
        const wrapped = wrapBase64(data);
        const lines = wrapped.split('\r\n');
        expect(lines.length).toBeGreaterThan(1);
        for (const line of lines) expect(line.length).toBeLessThanOrEqual(76);
        expect(lines.join('')).toBe(data);
    });

    it('returns an empty string for empty input', () => {
        expect(wrapBase64('')).toBe('');
    });
});

describe('multipart boundaries', () => {
    it('is deterministic for the same content', () => {
        expect(makeBoundary(['a', 'b'])).toBe(makeBoundary(['a', 'b']));
        expect(makeBoundary(['a', 'b'])).not.toBe(makeBoundary(['a', 'c']));
    });

    it('is valid RFC 2046 boundary syntax and under the 70-character maximum', () => {
        const boundary = makeBoundary(['payload']);
        expect(boundary.length).toBeLessThanOrEqual(70);
        expect(boundary).toMatch(/^[0-9A-Za-z'()+_,\-./:=? ]*[^ ]$/);
    });

    // The bump loop cannot be forced directly: the candidate is a hash of the
    // very content it is checked against, so there is no input that provably
    // contains its own first candidate. What is testable, and what RFC 2046
    // §5.1.1 actually requires, is the invariant — assert it over content
    // deliberately built to look like a boundary, including a previously
    // returned boundary fed straight back in.
    it('never occurs inside the content it delimits', () => {
        const seed = makeBoundary(['payload']);
        const digest = createHash('sha256').update('payload', 'utf8').digest('hex').slice(0, 32);
        const adversarial = [
            ['payload', seed],
            ['----=_Part_', `----=_Part_${digest}`, `----=_Part_${digest}_1`],
            [seed, seed, seed],
            ['--', '='.repeat(200)],
        ];
        for (const contents of adversarial) {
            const boundary = makeBoundary(contents);
            expect(contents.some((entry) => entry.includes(boundary))).toBe(false);
        }
    });

    it('assembleMultipart never emits a delimiter that appears in a part', () => {
        const raw = assembleMultipart(['To: a@b.com'], '----=_Part_ looks like a boundary', false, []);
        const body = raw.split('\r\n\r\n').slice(1).join('\r\n\r\n');
        // Exactly two delimiters (three pieces): the opening one for the single
        // body part and the closing one. Nothing in the content collides.
        expect(mimeParts(body, raw)).toHaveLength(3);
    });
});

// ---------------------------------------------------------------------------
// Builders — byte-level output
// ---------------------------------------------------------------------------
describe('constructRawMessage', () => {
    it('keeps an ASCII-only message byte-compatible apart from the quoted-printable body fix', async () => {
        const raw = await constructRawMessage(null, {
            to: ['alice@example.com'],
            subject: 'Hello',
            body: 'Hi there',
        });
        expect(Buffer.from(raw, 'base64url').toString('utf8')).toBe([
            'To: alice@example.com',
            'Subject: Hello',
            ...PLAIN_QP_HEADERS,
            '',
            'Hi there',
        ].join('\r\n'));
    });

    it.each([
        ['text', 'Coût = 12 €\nligne deux avec un espace final \n', 'text/plain', ['=C3=BB', '=3D'], 'û'],
        ['HTML', '<p>Bönjour — <b>gras</b></p>', 'text/html', [], 'ö'],
    ])('encodes a %s body as real quoted-printable, matching the declared transfer encoding', async (_kind, body, type, escapes, raw8bit) => {
        const raw = await constructRawMessage(null, { to: ['a@b.com'], subject: 'S', body });
        const { headerBlock, body: wireBody } = splitMessage(raw);
        expect(headerBlock).toContain(`Content-Type: ${type}; charset="UTF-8"`);
        expect(headerBlock).toContain('Content-Transfer-Encoding: quoted-printable');
        for (const escape of escapes) expect(wireBody).toContain(escape);
        if (raw8bit) expect(wireBody).not.toContain(raw8bit);
        expect(qpDecode(wireBody)).toBe(body.replace(/\n/g, '\r\n'));
    });

    it('holds every composed header line to 78 octets soft / 998 hard for a long CJK subject and Unicode recipients', async () => {
        const subject = '重要なお知らせ'.repeat(60);
        const to = Array.from({ length: 6 }, (_, index) => `受信者${index} <recipient-${index}@example-domain.com>`);
        const raw = await constructRawMessage(null, { to, subject, body: 'body' });
        const { headerBlock } = splitMessage(raw);

        expectLinesWithin(headerBlock, SOFT_LINE_LIMIT, HARD_LINE_LIMIT);
        expect(decodedHeader(headerBlock, 'Subject')).toBe(`Subject: ${subject}`);
        expect(decodedHeader(headerBlock, 'To')).toBe(`To: ${to.join(', ')}`);
    });

    it('never lets a subject introduce a new header field', async () => {
        const raw = await constructRawMessage(null, {
            to: ['a@b.com'],
            subject: 'ok\r\nBcc: attacker@example.com',
            body: 'x',
        });
        const { headerBlock } = splitMessage(raw);
        expect(headerBlock.toLowerCase()).not.toContain('bcc:');
    });
});

describe('constructRawMessageWithAttachments', () => {
    const attachment = {
        filename: '四半期レポート.pdf',
        mimeType: 'application/pdf',
        base64Data: Buffer.from('x'.repeat(400)).toString('base64'),
    };

    it('produces a well-formed multipart message with wrapped base64 and encoded filenames', async () => {
        const raw = await constructRawMessageWithAttachments(null, {
            to: ['Éloïse <eloise@example.com>'],
            subject: '添付ファイル',
            body: 'See attached',
            attachments: [attachment],
        });
        const { decoded, headerBlock } = splitMessage(raw);

        // Every physical line is legal, including the part headers.
        expectLinesWithin(decoded, HARD_LINE_LIMIT);

        const parts = mimeParts(decoded, headerBlock);
        expect(parts).toHaveLength(4); // preamble, body part, attachment part, closing "--"
        expect(decodeParameterValue(parts[2], 'filename')).toBe(attachment.filename);
        expect(decodeParameterValue(parts[2], 'name')).toBe(attachment.filename);
        // Payload is base64-wrapped at 76, not one unbroken line.
        expectWrappedBase64(parts[2], Buffer.from('x'.repeat(400)));
    });

    it.each([
        ['text/plain', false, 'line one\nline two'],
        ['text/html', true, '<p>one</p>\n<p>two</p>'],
    ])('canonicalizes multiline %s body bytes before base64 encoding', (_type, htmlMode, body) => {
        const raw = assembleMultipart(['To: a@b.com'], body, htmlMode, [attachment]);
        const payload = mimeParts(raw)[1].split('\r\n\r\n')[1].trim();
        const decoded = Buffer.from(payload.replace(/\r\n/g, ''), 'base64');

        expect(decoded.toString('utf8')).toBe(body.replace(/\n/g, '\r\n'));
        for (let index = 0; index < decoded.length; index += 1) {
            if (decoded[index] === 13) expect(decoded[index + 1]).toBe(10);
            if (decoded[index] === 10) expect(decoded[index - 1]).toBe(13);
        }
    });

    it('wraps the multipart body part at 76 as well', async () => {
        const raw = await constructRawMessageWithAttachments(null, {
            to: ['a@b.com'],
            subject: 'S',
            body: 'y'.repeat(1000),
            attachments: [attachment],
        });
        const { decoded, headerBlock } = splitMessage(raw);
        expectWrappedBase64(mimeParts(decoded, headerBlock)[1], Buffer.from('y'.repeat(1000)));
    });

    it('rejects a mimeType carrying a header-injection payload before anything is sent', async () => {
        await expect(constructRawMessageWithAttachments(null, {
            to: ['a@b.com'],
            subject: 'S',
            body: 'b',
            attachments: [{ ...attachment, mimeType: 'application/pdf\r\nBcc: attacker@example.com' }],
        })).rejects.toThrow();
    });

    it('produces no extra header field for an injected filename', async () => {
        const raw = await constructRawMessageWithAttachments(null, {
            to: ['a@b.com'],
            subject: 'S',
            body: 'b',
            attachments: [{ ...attachment, filename: 'evil"\r\nBcc: attacker@example.com.pdf' }],
        });
        const decoded = Buffer.from(raw, 'base64url').toString('utf8');
        for (const line of decoded.split('\r\n')) {
            expect(line.toLowerCase().startsWith('bcc:')).toBe(false);
        }
    });
});

// ---------------------------------------------------------------------------
// assembleSinglePart / assembleMultipart (shared by reply and forward)
// ---------------------------------------------------------------------------
describe('shared assemblers', () => {
    // An empty body still gets exactly one header/body separator.
    it.each([
        ['héllo', 'h=C3=A9llo'],
        ['', ''],
    ])('assembleSinglePart(%p) emits headers, one blank line, and a quoted-printable body', (body, wireBody) => {
        const raw = assembleSinglePart(['To: a@b.com'], body, false);
        expect(raw.indexOf('\r\n\r\n')).toBe(raw.lastIndexOf('\r\n\r\n'));
        expect(raw).toBe(['To: a@b.com', ...PLAIN_QP_HEADERS, '', wireBody].join('\r\n'));
    });

    it('toBase64Url round-trips the raw message', () => {
        const raw = assembleSinglePart(['To: a@b.com'], 'body', false);
        expect(Buffer.from(toBase64Url(raw), 'base64url').toString('utf8')).toBe(raw);
        expect(toBase64Url(raw)).not.toMatch(/[+/=]/);
    });
});

// ---------------------------------------------------------------------------
// Tool-execution tests: the raw payload each of the four surfaces actually
// sends through the Gmail client.
// ---------------------------------------------------------------------------
const sent = [];

jest.unstable_mockModule('../dist/clients.js', () => ({
    getGmailClient: async () => gmailStub,
}));

// Deliberately chosen so its base64 contains '+' and '/', which become '-' and
// '_' in the base64url Gmail hands back — the normalization the forward path
// must undo before re-attaching.
const ORIGINAL_ATTACHMENT_BYTES = Buffer.from(Array.from({ length: 300 }, (_, index) => (index * 7) % 256));

const ORIGINAL_MESSAGE = {
    id: 'msg-1',
    threadId: 'thread-1',
    payload: {
        mimeType: 'multipart/mixed',
        headers: [
            { name: 'From', value: 'Sénder Ünicode <sender@example.com>' },
            { name: 'To', value: 'me@example.com' },
            { name: 'Subject', value: '会議のご案内' },
            { name: 'Date', value: 'Mon, 1 Jan 2024 00:00:00 +0000' },
            { name: 'Message-ID', value: '<original@example.com>' },
        ],
        parts: [
            { mimeType: 'text/plain', body: { data: Buffer.from('original bödy').toString('base64') } },
            {
                mimeType: 'application/pdf',
                filename: '添付.pdf',
                body: { attachmentId: 'att-1' },
            },
        ],
    },
};

const gmailStub = {
    users: {
        getProfile: async () => ({ data: { emailAddress: 'me@example.com' } }),
        messages: {
            get: async () => ({ data: JSON.parse(JSON.stringify(ORIGINAL_MESSAGE)) }),
            send: async (request) => {
                sent.push(request);
                return { data: { id: 'sent-1' } };
            },
            attachments: {
                get: async () => ({ data: { data: ORIGINAL_ATTACHMENT_BYTES.toString('base64url') } }),
            },
        },
        drafts: {
            create: async (request) => {
                sent.push(request);
                return { data: { id: 'draft-1' } };
            },
            update: async (request) => {
                sent.push(request);
                return { data: { id: 'draft-1' } };
            },
        },
        threads: {
            get: async () => ({ data: { messages: [] } }),
        },
    },
};

const createMockServer = () => {
    const tools = new Map();
    return {
        addTool(tool) { tools.set(tool.name, tool); },
        getTools() { return tools; },
    };
};

let tools;

beforeAll(async () => {
    const server = createMockServer();
    const messages = await import('../dist/tools/gmail/messages.js');
    const drafts = await import('../dist/tools/gmail/drafts.js');
    messages.register(server);
    drafts.register(server);
    tools = server.getTools();
});

const lastRaw = () => {
    const request = sent[sent.length - 1];
    return request.requestBody.raw ?? request.requestBody.message.raw;
};


describe('tool execution: raw payload on the wire', () => {
    it.each(['createDraft', 'updateDraft', 'sendMessage'])('%s preserves the supplied body unless quoting is requested', async name => {
        const stub = jest.spyOn(gmailStub.users.threads, 'get').mockResolvedValue({ data: { messages: [ORIGINAL_MESSAGE] } });
        try {
            for (const body of ['My reply', '<p>My reply</p>']) {
                for (const quoteThread of [undefined, true]) {
                    await tools.get(name).execute({ id: 'draft-1', threadId: 'thread-1', body, quoteThread }, {});
                    const raw = splitMessage(lastRaw());
                    const decoded = qpDecode(raw.body);
                    expect(raw.headerBlock).toContain('In-Reply-To: <original@example.com>');
                    expect(raw.headerBlock).toContain('References: <original@example.com>');
                    if (!quoteThread) expect(decoded).toBe(body);
                    else if (body.startsWith('<')) {
                        expect(decoded).toContain('&lt;sender@example.com&gt;');
                        expect(decoded).toContain('<blockquote class="gmail_quote" type="cite">original bödy</blockquote>');
                    } else expect(decoded).toMatch(/wrote:\r?\n> original bödy/);
                }
            }
        } finally {
            stub.mockRestore();
        }
    });

    it('quotes the complete HTML-only parent without embedding its markup or text attachments', async () => {
        const parent = { payload: { headers: ORIGINAL_MESSAGE.payload.headers, parts: [
            { filename: 'notes.txt', mimeType: 'text/plain', body: { data: Buffer.from('private attachment').toString('base64url') } },
            { mimeType: 'text/html', body: { data: Buffer.from('<p>Fish &amp; chips</p><p>Last line</p>').toString('base64url') } },
        ] } };
        const gmail = { users: { threads: { get: async () => ({ data: { messages: [parent] } }) } } };
        const raw = await constructRawMessage(gmail, { threadId: 'thread-1', body: '<p>Reply</p>', quoteThread: true });
        const body = qpDecode(splitMessage(raw).body);
        expect(body).toContain('Fish &amp; chips<br><br>Last line');
        expect(body).not.toContain('private attachment');
    });

    it.each(['sendMessage', 'createDraft', 'updateDraft'])('%s keeps draft-only subjects across compose paths', async name => {
        const draft = { ...ORIGINAL_MESSAGE, labelIds: ['DRAFT'], payload: { headers: [{ name: 'Subject', value: 'Saved' }] } };
        const stub = jest.spyOn(gmailStub.users.threads, 'get').mockResolvedValue({ data: { messages: [draft] } });
        try {
            for (const body of ['Reply', '<p>Reply</p>']) for (const subject of [undefined, 'Edited']) {
                for (const attachments of [[], [{ filename: 'a.txt', mimeType: 'text/plain', base64Data: 'YQ==' }]]) {
                    await tools.get(name).execute({ threadId: 't', id: 'd', body, attachments, subject }, {});
                    expect(splitMessage(lastRaw()).headerBlock).toContain('Subject: ' + (subject || 'Saved'));
                }
            }
        } finally { stub.mockRestore(); }
    });

    it('retains the sent parent subject when a caller supplies a different one', async () => {
        const payload = { headers: [{ name: 'Subject', value: 'Budget review' }, { name: 'Message-ID', value: '<parent@example.com>' }] };
        const gmail = { users: { threads: { get: async () => ({ data: { messages: [{ payload }] } }) } } };
        const raw = splitMessage(await constructRawMessage(gmail, { threadId: 't', subject: 'Other' }));
        expect(logicalHeader(raw.headerBlock, 'Subject')).toBe('Subject: Re: Budget review');
        expect(raw.headerBlock).toContain('In-Reply-To: <parent@example.com>');
    });

    it('quotes detached inline text from the sent parent before a trailing draft', async () => {
        const parent = { ...ORIGINAL_MESSAGE, payload: { ...ORIGINAL_MESSAGE.payload, mimeType: 'text/plain', body: { attachmentId: 'body' }, parts: [] } };
        const get = jest.fn(async () => ({ data: { data: 'aGVsbG8=' } }));
        const gmail = { users: { messages: { attachments: { get } }, threads: { get: async () => ({ data: { messages: [parent, { labelIds: ['DRAFT'] }] } }) } } };
        const raw = splitMessage(await constructRawMessage(gmail, { threadId: 't', quoteThread: true }));
        expect(raw.headerBlock).toContain('In-Reply-To: <original@example.com>');
        expect(qpDecode(raw.body)).toContain('> hello');
        expect(get).toHaveBeenCalledWith({ userId: 'me', messageId: parent.id, id: 'body' });
    });

    it('labels estimates and distinguishes resumed counts after a timeout', async () => {
        const tool = tools.get('listMessages');
        const controller = new AbortController();
        const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
        gmailStub.users.messages.list = jest.fn().mockResolvedValueOnce({ data: { resultSizeEstimate: 201 } })
            .mockResolvedValueOnce({ data: { messages: [{ id: 'a' }], nextPageToken: 'resume' } })
            .mockImplementationOnce(async () => { controller.abort(); throw Error('timeout'); })
            .mockResolvedValueOnce({ data: { messages: [{ id: 'b' }] } });
        try {
            expect(JSON.parse(await tool.execute({})).resultSizeEstimateIsApproximate).toBe(true);
            expect(JSON.parse(await tool.execute({ countOnly: true }))).toEqual({ complete: false, lowerBound: 1, nextPageToken: 'resume' });
            timeout.mockReturnValue(new AbortController().signal);
            expect(JSON.parse(await tool.execute({ countOnly: true, pageToken: 'resume' }))).toEqual({ complete: true, counted: 1, resumed: true });
        } finally { timeout.mockRestore(); delete gmailStub.users.messages.list; }
    });

    const continuedAsciiFilename = 'Quarterly report; finance  '.repeat(7) + 'final.pdf';

    it('preserves section-edge spaces in mailparser', async () => {
        const parsed = await simpleParser(assembleMultipart([], '', false, [{ filename: continuedAsciiFilename, mimeType: 'text/plain', base64Data: 'YQ==' }]));
        expect(parsed.attachments[0].filename).toBe(continuedAsciiFilename);
    });

    const python = process.platform === 'win32' ? 'python' : 'python3';
    const pythonTest = spawnSync(python, ['-c', 'import email']).status === 0 ? it : it.skip;
    pythonTest('round-trips a continued ASCII filename through Python email', () => {
        const header = buildContentDispositionHeader('attachment', continuedAsciiFilename);
        const script = "import sys; from email import policy; from email.parser import BytesParser; print(BytesParser(policy=policy.default).parsebytes(sys.stdin.buffer.read()).get_filename())";
        expect(execFileSync(python, ['-c', script], {
            input: header + '\r\n\r\n', encoding: 'utf8',
        }).trimEnd()).toBe(continuedAsciiFilename);
    });

    it.each([2, 21])('counts only IDs for a %i-page query within its budget', async pages => {
        const get = jest.spyOn(gmailStub.users.messages, 'get');
        const list = jest.fn(async ({ pageToken }) => {
            const page = Number(pageToken ?? 1);
            return { data: { messages: [{ id: String(page) }], nextPageToken: page < pages ? String(page + 1) : undefined } };
        });
        gmailStub.users.messages.list = list;
        try {
            const filters = { q: 'subject:test', labelIds: ['INBOX'], includeSpamTrash: true };
            const result = JSON.parse(await tools.get('listMessages').execute({ ...filters, countOnly: true, format: 'full' }));
            expect(result).toEqual(pages === 2 ? { complete: true, total: 2 } : { complete: false, lowerBound: 20, nextPageToken: '21' });
            expect(list).toHaveBeenCalledTimes(Math.min(pages, 20));
            for (const [request] of list.mock.calls) expect(request).toMatchObject({ ...filters, maxResults: 500, fields: 'messages/id,nextPageToken' });
            expect(get).not.toHaveBeenCalled();
        } finally {
            delete gmailStub.users.messages.list;
            get.mockRestore();
        }
    });

    it.each([
        ['sendMessage', { to: ['Éloïse <eloise@example.com>'], subject: '日本語'.repeat(200), body: 'body' }, undefined],
        ['createDraft', { to: ['Éloïse <eloise@example.com>'], subject: 'Bönjour', body: 'corps héllo' }, { log: { info() {} } }],
        ['updateDraft', { id: 'draft-1', to: ['a@b.com'], subject: 'Ünicode', body: 'x' }, undefined],
    ])('%s routes a Unicode subject and body through the shared encoder', async (name, args, context) => {
        await tools.get(name).execute(args, context);
        const { headerBlock, body } = splitMessage(lastRaw());
        expectLinesWithin(headerBlock, SOFT_LINE_LIMIT);
        expect(decodedHeader(headerBlock, 'Subject')).toBe(`Subject: ${args.subject}`);
        expect(qpDecode(body)).toBe(args.body);
    });

    it.each(['sendMessage', 'createDraft', 'updateDraft'])('%s preserves literal equals signs in HTML bodies through the wire encoding path', async (toolName) => {
        const body = '<a href="https://example.com/page?tab=t.0#heading=h.abc">link</a>\n'
            + '<a href="https://www.linkedin.com/feed/update/urn:li:share:7495913127058976769/?actorCompanyId=106734664">post</a>';
        await tools.get(toolName).execute({
            ...(toolName === 'updateDraft' ? { id: 'draft-1' } : {}),
            to: ['a@b.com'],
            subject: 'HTML',
            body,
        }, { log: { info() {} } });
        const { headerBlock, body: wireBody } = splitMessage(lastRaw());

        expect(headerBlock).toContain('Content-Type: text/html; charset="UTF-8"');
        expect(qpDecode(wireBody)).toBe(body.replace(/\n/g, '\r\n'));
    });

    it('replyMessage encodes the Re: subject, encodes the sender display name, and leaves the addr-spec and Message-ID alone', async () => {
        await tools.get('replyMessage').execute({ messageId: 'msg-1', body: 'réponse' });
        const { headerBlock, body } = splitMessage(lastRaw());

        expect(decodedHeader(headerBlock, 'Subject')).toBe('Subject: Re: 会議のご案内');
        expect(decodedHeader(headerBlock, 'To')).toBe('To: Sénder Ünicode <sender@example.com>');
        expect(logicalHeader(headerBlock, 'In-Reply-To')).toBe('In-Reply-To: <original@example.com>');
        expect(headerBlock).toContain('Content-Transfer-Encoding: quoted-printable');
        expect(qpDecode(body)).toContain('réponse');
        expectLinesWithin(headerBlock, HARD_LINE_LIMIT);
    });

    it('replyMessage encodes attachment filenames and wraps their base64', async () => {
        await tools.get('replyMessage').execute({
            messageId: 'msg-1',
            body: 'avec pièce jointe',
            attachments: [{
                filename: '請求書_2026_très_long_nom_de_fichier.pdf',
                mimeType: 'application/pdf',
                base64Data: Buffer.from('q'.repeat(500)).toString('base64'),
            }],
        });
        const { decoded, headerBlock } = splitMessage(lastRaw());
        const attachmentPart = mimeParts(decoded, headerBlock)[2];
        expect(decodeParameterValue(attachmentPart, 'filename')).toBe('請求書_2026_très_long_nom_de_fichier.pdf');
        expectWrappedBase64(attachmentPart, Buffer.from('q'.repeat(500)));
        expectLinesWithin(decoded, HARD_LINE_LIMIT);
    });

    it('replyMessage rejects an injected mimeType', async () => {
        await expect(tools.get('replyMessage').execute({
            messageId: 'msg-1',
            body: 'x',
            attachments: [{ filename: 'a.pdf', mimeType: 'application/pdf\r\nBcc: e@x.com', base64Data: 'QQ==' }],
        })).rejects.toThrow();
    });

    it('forwardMessage encodes the Fwd: subject and re-attaches originals with wrapped base64', async () => {
        await tools.get('forwardMessage').execute({
            messageId: 'msg-1',
            to: ['Reçipient <r@example.com>'],
            body: 'FYI — voir ci-dessous',
        });
        const { decoded, headerBlock } = splitMessage(lastRaw());
        expect(decodedHeader(headerBlock, 'Subject')).toBe('Subject: Fwd: 会議のご案内');
        expect(decodedHeader(headerBlock, 'To')).toBe('To: Reçipient <r@example.com>');

        const attachmentPart = mimeParts(decoded, headerBlock)[2];
        expect(decodeParameterValue(attachmentPart, 'filename')).toBe('添付.pdf');
        // The forwarded payload arrives from Gmail as base64url and must be
        // normalized to standard base64 before it goes back out.
        expect(ORIGINAL_ATTACHMENT_BYTES.toString('base64')).toMatch(/[+/]/); // the case actually exercised
        expect(expectWrappedBase64(attachmentPart, ORIGINAL_ATTACHMENT_BYTES)).not.toMatch(/[-_]/);
    });

    it('forwardMessage without attachments still declares quoted-printable truthfully', async () => {
        await tools.get('forwardMessage').execute({
            messageId: 'msg-1',
            to: ['r@example.com'],
            body: 'note',
            includeAttachments: false,
        });
        const { headerBlock, body } = splitMessage(lastRaw());
        expect(headerBlock).toContain('Content-Transfer-Encoding: quoted-printable');
        expect(qpDecode(body)).toContain('original bödy');
        expect(body).not.toContain('ö');
    });
});
