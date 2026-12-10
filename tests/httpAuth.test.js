// Tests for the shared HTTP transport's application-level auth + origin guard
// (PR #36 review). These exercise the pure auth helpers and `checkHttpAuth`,
// the single gate the facade in dist/mcpServer.js runs ahead of routing — no
// network or Google APIs.
//
// The session era's two extra entry points are gone with the FastMCP runtime:
// `createHttpAuthenticate` (the hook FastMCP called on session creation) and
// `createHttpRequestGuard` / `startWithRequestGuard` (the http.createServer
// monkey-patch that covered the Mcp-Session-Id-dispatched GET/DELETE branches
// and mcp-proxy's unremovable /sse and /messages routes). Their coverage lives
// on here as `checkHttpAuth` cases, plus the facade's own wire tests in
// tests/mcpServerFacade.test.js, which assert the gate runs before /healthz,
// before /mcp, and before the 404 that former session routes now get.
import { describe, it, expect } from '@jest/globals';
import {
    resolveHttpAuthConfig,
    assertSafeHttpBinding,
    generateToken,
    isLoopbackHost,
    isOriginAllowed,
    extractBearerToken,
    tokensMatch,
    checkHttpAuth,
} from '../dist/httpAuth.js';

// Minimal http.IncomingMessage stand-in: only headers are read.
const req = (headers = {}) => ({ headers });

describe('httpAuth', () => {
    describe('resolveHttpAuthConfig', () => {
        it.each([
            ['defaults to loopback host, auth enabled, no explicit token', {},
                { explicitToken: '', noAuth: false, host: '127.0.0.1', allowedOrigins: [] }],
            ['reads explicit token, host, and allow-listed origins', {
                GOOGLE_MCP_HTTP_TOKEN: '  secret123  ',
                GOOGLE_MCP_HTTP_HOST: '0.0.0.0',
                GOOGLE_MCP_HTTP_ALLOWED_ORIGINS: 'https://a.example, https://b.example',
            }, { explicitToken: 'secret123', noAuth: false, host: '0.0.0.0', allowedOrigins: ['https://a.example', 'https://b.example'] }],
            // `env.HOST || '127.0.0.1'` treats a whitespace-only string as truthy,
            // so it is never replaced by the loopback default; only the
            // subsequent .trim() empties it. assertSafeHttpBinding is what
            // actually rejects this, not resolveHttpAuthConfig itself.
            ['resolves a whitespace-only host down to an empty string', { GOOGLE_MCP_HTTP_HOST: '   ' },
                { explicitToken: '', noAuth: false, host: '', allowedOrigins: [] }],
        ])('%s', (_label, env, expected) => {
            expect(resolveHttpAuthConfig(env)).toEqual(expected);
        });

        it.each([['1', true], ['true', true], ['no', false], ['', false]])('parses GOOGLE_MCP_HTTP_NO_AUTH=%p as noAuth=%p', (value, expected) => {
            expect(resolveHttpAuthConfig({ GOOGLE_MCP_HTTP_NO_AUTH: value }).noAuth).toBe(expected);
        });

        it('feeds a remote-exposure combination straight into assertSafeHttpBinding', () => {
            const cfg = resolveHttpAuthConfig({
                GOOGLE_MCP_HTTP_NO_AUTH: '1',
                GOOGLE_MCP_HTTP_HOST: '0.0.0.0',
            });
            expect(() => assertSafeHttpBinding(cfg)).toThrow(/Refusing to start/);
        });
    });

    // Merge-blocking finding on PR #59: GOOGLE_MCP_HTTP_NO_AUTH=1 combined with
    // a non-loopback GOOGLE_MCP_HTTP_HOST (e.g. 0.0.0.0) started a remotely
    // reachable, completely unauthenticated server. A log line after binding
    // is not a safeguard for that credential boundary — startup must refuse.
    describe('assertSafeHttpBinding', () => {
        it.each(['127.0.0.1', 'localhost', '::1'])('allows noAuth with the loopback host %p', (host) => {
            expect(() => assertSafeHttpBinding({ host, noAuth: true })).not.toThrow();
        });

        it.each([
            // Until TLS exists, even an authenticated server stays loopback-only.
            ['0.0.0.0', false, /loopback-only/],
            ['0.0.0.0', true, /Refusing to start/],
            ['::', true, /Refusing to start/],
            ['192.168.1.50', true, /Refusing to start/],
            ['my-machine.local', true, /Refusing to start/],
            // An empty host after trimming, regardless of noAuth.
            ['', false, /empty/],
            ['   ', false, /empty/],
            ['   ', true, /empty/],
        ])('rejects host %p with noAuth=%p', (host, noAuth, expected) => {
            expect(() => assertSafeHttpBinding({ host, noAuth })).toThrow(expected);
        });
    });

    describe('generateToken', () => {
        it('produces a high-entropy, URL-safe, non-repeating token', () => {
            const a = generateToken();
            const b = generateToken();
            expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
            expect(a.length).toBeGreaterThanOrEqual(24);
            expect(a).not.toBe(b);
        });
    });

    it.each([
        ['localhost', true], ['127.0.0.1', true], ['::1', true],
        ['evil.example', false], ['10.0.0.5', false],
    ])('isLoopbackHost(%p) is %p', (host, expected) => {
        expect(isLoopbackHost(host)).toBe(expected);
    });

    it.each([
        // No Origin at all: native MCP clients.
        [undefined, [], true],
        ['', [], true],
        ['http://localhost:3000', [], true],
        ['http://127.0.0.1:9999', [], true],
        ['https://evil.example', [], false],
        ['https://trusted.example', ['https://trusted.example'], true],
        ['not a url', [], false],
    ])('isOriginAllowed(%p, %p) is %p', (origin, allowList, expected) => {
        expect(isOriginAllowed(origin, allowList)).toBe(expected);
    });

    it.each([
        [{ authorization: 'Bearer abc.def' }, 'abc.def'],
        [{ authorization: 'bearer XYZ' }, 'XYZ'],
        // Falls back to X-MCP-Token.
        [{ 'x-mcp-token': 'tok' }, 'tok'],
        [{}, null],
        [{ authorization: 'Basic zzz' }, null],
    ])('extractBearerToken(%p) is %p', (headers, expected) => {
        expect(extractBearerToken(req(headers))).toBe(expected);
    });

    it.each([
        ['s3cret', 's3cret', true],
        // Mismatches, length differences, empties, and non-strings.
        ['s3cret', 'other', false],
        ['s3cret', 's3cre', false],
        ['', '', false],
        [null, 's3cret', false],
        [undefined, undefined, false],
    ])('tokensMatch(%p, %p) is %p', (a, b, expected) => {
        expect(tokensMatch(a, b)).toBe(expected);
    });

    // The gate the facade applies to every HTTP request before it routes.
    // Ported from the removed createHttpAuthenticate/createHttpRequestGuard
    // suites: same accept/reject matrix, now asserted on the one function that
    // survived the cutover. Rejections are compared whole, which also pins that
    // the server-side reason differs from the caller-facing message and that
    // neither string carries the configured token.
    describe('checkHttpAuth', () => {
        const token = 'correct-horse-battery-staple';
        const unauthorized = {
            ok: false, status: 401,
            message: 'Unauthorized: missing or invalid authentication token',
            reason: 'Rejected HTTP request: missing or invalid authentication token.',
        };
        const forbidden = {
            ok: false, status: 403,
            message: 'Forbidden: request Origin is not allowed',
            reason: 'Rejected HTTP request from disallowed Origin: https://evil.example',
        };

        it.each([
            ['accepts a request with the correct bearer token', { authorization: `Bearer ${token}` }, { token }, { ok: true }],
            ['accepts the X-MCP-Token alternative header', { 'x-mcp-token': token }, { token }, { ok: true }],
            ['rejects a missing token with 401', {}, { token }, unauthorized],
            ['rejects a wrong token with 401', { authorization: 'Bearer wrong' }, { token }, unauthorized],
            ['rejects a foreign browser Origin with 403 even when the token is right',
                { authorization: `Bearer ${token}`, origin: 'https://evil.example' }, { token }, forbidden],
            ['checks Origin before the token, so a disallowed Origin is 403 and not 401',
                { origin: 'https://evil.example' }, { token }, forbidden],
            ['allows a loopback Origin with a valid token',
                { authorization: `Bearer ${token}`, origin: 'http://localhost:5173' }, { token }, { ok: true }],
            ['honors the explicit Origin allow-list',
                { authorization: `Bearer ${token}`, origin: 'https://trusted.example' }, { token, allowedOrigins: ['https://trusted.example'] }, { ok: true }],
            ['skips the token check when noAuth is set', {}, { noAuth: true }, { ok: true }],
            ['still guards Origin when noAuth is set', { origin: 'https://evil.example' }, { noAuth: true }, forbidden],
        ])('%s', (_label, headers, config, expected) => {
            expect(checkHttpAuth(headers, config)).toEqual(expected);
        });
    });
});
