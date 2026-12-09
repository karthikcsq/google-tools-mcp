// Combined auth for google-tools-mcp.
// Merges GDrive + Gmail scopes into a single OAuth flow.
// Config dir: ~/.config/google-tools-mcp/ (with GOOGLE_MCP_PROFILE subdirs).
// `google.auth.OAuth2` was only ever OAuth2Client re-exported from
// google-auth-library, which is already a direct dependency, so this file needs
// no scoped API package at all (#71).
import { JWT, OAuth2Client } from 'google-auth-library';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as http from 'http';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { fileURLToPath } from 'url';
import { logger } from './logger.js';
import { getConfigDir, loadConfigFiles } from './config.js';
import { openBrowser as openBrowserSafely } from './shellSafe.js';

import { configuredScopes, SCOPES, SERVICE_SCOPES, requestedScopes } from './authScopes.js';
import { publicError } from './errors.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRootDir = path.resolve(__dirname, '..');
const cwd = process.cwd();
const CREDENTIALS_PATH = path.join(projectRootDir, 'credentials.json');

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------
function getTokenPath() {
    return path.join(getConfigDir(), 'token.json');
}

// ---------------------------------------------------------------------------
// Client secrets resolution
// ---------------------------------------------------------------------------
export async function loadClientSecrets() {
    loadConfigFiles();
    if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
        return { client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET };
    }
    const configDir = getConfigDir();
    if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
        logger.info('Loaded client credentials from .env file.');
        return { client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET };
    }
    const credentialsPaths = [
        path.join(configDir, 'credentials.json'),
        path.join(cwd, 'credentials.json'),
        CREDENTIALS_PATH,
    ];
    for (const credPath of credentialsPaths) {
        try {
            const content = await fs.readFile(credPath, 'utf8');
            const keys = JSON.parse(content);
            const key = keys.installed || keys.web;
            if (key) {
                logger.info('Loaded client credentials from', credPath);
                return { client_id: key.client_id, client_secret: key.client_secret };
            }
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
        }
    }
    const configDirDisplay = configDir.replace(os.homedir(), '~');
    throw new Error(
        'No OAuth credentials found. Provide them in any of these ways:\n' +
        `  1. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET env vars in your MCP config\n` +
        `  2. Create a .env file with GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in ${configDirDisplay}/ or your project directory\n` +
        `  3. Place your credentials.json (from Google Cloud Console) in ${configDirDisplay}/ or your project directory`
    );
}

// ---------------------------------------------------------------------------
// Service account auth
// ---------------------------------------------------------------------------
async function authorizeWithServiceAccount() {
    const serviceAccountPath = process.env.SERVICE_ACCOUNT_PATH;
    const impersonateUser = process.env.GOOGLE_IMPERSONATE_USER;
    try {
        const keyFileContent = await fs.readFile(serviceAccountPath, 'utf8');
        const serviceAccountKey = JSON.parse(keyFileContent);
        const auth = new JWT({
            email: serviceAccountKey.client_email,
            key: serviceAccountKey.private_key,
            scopes: SCOPES,
            subject: impersonateUser,
        });
        await auth.authorize();
        if (impersonateUser) {
            logger.info("Service Account authentication successful, impersonating:", impersonateUser);
        } else {
            logger.info('Service Account authentication successful!');
        }
        return auth;
    } catch (error) {
        if (error.code === 'ENOENT') {
            logger.error("FATAL: Service account key file not found at path:", serviceAccountPath);
            throw new Error('Service account key file not found. Please check the path in SERVICE_ACCOUNT_PATH.');
        }
        logger.error('FATAL: Error loading or authorizing the service account key:', error.message);
        throw new Error('Failed to authorize using the service account.');
    }
}

// ---------------------------------------------------------------------------
// Token persistence
// ---------------------------------------------------------------------------
async function loadSavedCredentialsIfExist() {
    let credentials;
    try {
        credentials = JSON.parse(await fs.readFile(getTokenPath(), 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
        throw error;
    }
    if (!credentials?.refresh_token) return null;
    const { client_secret, client_id } = await loadClientSecrets();
    const client = new OAuth2Client(client_id, client_secret);
    client.setCredentials(credentials);
    return client;
}

async function saveCredentials(client) {
    const { client_secret, client_id } = await loadClientSecrets();
    const tokenPath = await persistTokenCredentials({ clientId: client_id, clientSecret: client_secret,
        scopes: client.credentials.scopes, refreshToken: client.credentials.refresh_token });
    logger.info('Token stored to', tokenPath);
}

export async function persistTokenCredentials({ clientId, clientSecret, refreshToken, scopes }, {
    configDir = getConfigDir(), mkdir = fs.mkdir, chmod = fs.chmod, open = fs.open,
    rename = fs.rename, unlink = fs.unlink,
} = {}) {
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    await chmod(configDir, 0o700);
    const tokenPath = path.join(configDir, 'token.json');
    const payload = JSON.stringify({
        type: 'authorized_user', client_id: clientId, client_secret: clientSecret,
        refresh_token: refreshToken, scopes,
    }, null, 2);
    const temporary = `${tokenPath}.tmp-${process.pid}-${Date.now()}`;
    let handle;
    try {
        handle = await open(temporary, 'wx', 0o600);
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
        await handle.close();
        handle = null;
        await rename(temporary, tokenPath);
        await chmod(tokenPath, 0o600);
    } finally {
        await handle?.close().catch(() => {});
        await unlink(temporary).catch(() => {});
    }
    return tokenPath;
}

// ---------------------------------------------------------------------------
// Interactive OAuth browser flow
// ---------------------------------------------------------------------------
function getOAuthCallbackPort() {
    const configured = process.env.GOOGLE_MCP_OAUTH_PORT;
    if (configured === undefined || configured === '') return 0;

    if (!/^\d+$/.test(configured)) {
        throw new Error('GOOGLE_MCP_OAUTH_PORT must be an integer from 1 through 65535.');
    }
    const port = Number(configured);
    if (port < 1 || port > 65535) {
        throw new Error('GOOGLE_MCP_OAUTH_PORT must be an integer from 1 through 65535.');
    }
    return port;
}

// RFC 7636 PKCE. Generated here rather than through the library's
// generateCodeVerifierAsync so the pair is plain data the callback handler can
// close over without holding a client reference, and so the unit tests that
// mock google-auth-library do not have to reimplement it.
function createPkcePair() {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
}

/** Constant-time compare of the `state` we issued against the one that came back. */
function stateMatches(expected, received) {
    if (typeof received !== 'string') return false;
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(received, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
}

function authorizationUrl(oAuth2Client, requestedScopes, state, challenge) {
    return oAuth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: requestedScopes.join(' '),
        include_granted_scopes: true,
        state,
        // Google receives only the challenge until the token exchange.
        code_challenge_method: 'S256',
        code_challenge: challenge,
        // Google only guarantees a refresh_token on the FIRST exchange for a
        // given client/user/scope combination — without forcing re-consent, a
        // returning user (stale/deleted token.json, invalid_grant recovery,
        // a fresh machine reusing the same Google account) can complete the
        // exchange without one, silently losing persistent offline access
        // (issue #115). Google always shows the consent screen anyway on a
        // genuinely first-time authorization, so this costs first-time users
        // nothing while making every other case obtain a refresh token too
        // (https://developers.google.com/identity/protocols/oauth2/web-server).
        prompt: 'consent',
    });
}

async function authenticate(requestedScopes, service) {
    const { client_secret, client_id } = await loadClientSecrets();
    const server = http.createServer();
    const requestedPort = getOAuthCallbackPort();
    // `server.listen` reports failure by emitting 'error', never by throwing or
    // by skipping the callback. A resolve-only Promise therefore never settles
    // when the configured port is taken: authenticate() hangs for the life of
    // the process, the EADDRINUSE reaches the process-level handler in
    // index.js which only logs it, and the `port_in_use` remedy that
    // clients.js already knows how to render is unreachable. Reject instead,
    // the way startV2HttpServer in mcpServer.js already does.
    await new Promise((resolve, reject) => {
        const onError = (error) => {
            server.close();
            if (error?.code !== 'EADDRINUSE') {
                reject(error);
                return;
            }
            // Keep `code` on the rethrown error so classifyAuthFailure in
            // clients.js still maps it to the port_in_use guidance.
            const conflict = new Error(
                `The OAuth callback port ${requestedPort} is already in use, so the browser `
                + 'authorization flow could not start. Free that port, or set '
                + 'GOOGLE_MCP_OAUTH_PORT to a different port, or unset it to use an ephemeral one.'
            );
            conflict.code = 'EADDRINUSE';
            reject(conflict);
        };
        server.once('error', onError);
        server.listen(requestedPort, 'localhost', () => {
            server.removeListener('error', onError);
            resolve();
        });
    });
    const port = server.address().port;
    const redirectUri = `http://localhost:${port}`;
    const oAuth2Client = new OAuth2Client(client_id, client_secret, redirectUri);
    const state = randomBytes(32).toString('base64url');
    const pkce = createPkcePair();
    const authorizeUrl = authorizationUrl(oAuth2Client, requestedScopes, state, pkce.challenge);
    logger.info('Opening browser for Google authorization...');
    logger.info('If the browser does not open, visit this URL:', authorizeUrl);
    void openBrowserSafely(authorizeUrl).then((opened) => {
        if (!opened) logger.warn('Could not auto-open browser. Please open this URL manually.');
    });
    const OAUTH_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
    const code = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            server.close();
            reject(new Error(
                'OAuth flow timed out after 5 minutes. ' +
                'Please re-run `google-tools-mcp auth` or call the `troubleshoot` tool.'
            ));
        }, OAUTH_TIMEOUT_MS);
        server.on('request', (req, res) => {
            const url = new URL(req.url, `http://localhost:${port}`);
            const authCode = url.searchParams.get('code');
            const error = url.searchParams.get('error');
            // Checked before either outcome below settles the Promise, so a
            // forged callback can deliver neither a code nor a failure. Note
            // that a mismatch does NOT reject: rejecting would let anyone who
            // can reach this port cancel a legitimate sign-in that is still in
            // progress. Ignore it and keep waiting; the five-minute timeout
            // above is what bounds the flow.
            if ((authCode || error) && !stateMatches(state, url.searchParams.get('state'))) {
                logger.warn('Ignoring an OAuth callback whose state did not match this authorization request.');
                res.writeHead(400, { 'Content-Type': 'text/html' });
                res.end('<h1>Authorization rejected</h1><p>This response did not come from the sign-in this app started. You can close this tab.</p>');
                return;
            }
            if (error) {
                clearTimeout(timeout);
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end('<h1>Authorization failed</h1><p>You can close this tab.</p>');
                server.close();
                reject(new Error(`Authorization error: ${error}`));
                return;
            }
            if (authCode) {
                clearTimeout(timeout);
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end('<h1>Google authorization successful!</h1><p>You can close this tab.</p>');
                server.close();
                resolve(authCode);
                return;
            }
            // Unrecognized request (favicon, prefetch, etc.) — respond so the
            // browser does not hang, but do not settle the Promise.
            res.writeHead(404);
            res.end();
        });
    });
    const { tokens } = await oAuth2Client.getToken({ code, codeVerifier: pkce.verifier });
    return finishConsent(oAuth2Client, tokens, requestedScopes, service);
}

async function finishConsent(oAuth2Client, tokens, requestedScopes, service) {
    oAuth2Client.setCredentials({ ...tokens, scopes: tokens.scope?.trim().split(/\s+/).filter(Boolean) });
    if (!tokens.refresh_token) {
        // Nothing durable was saved: the next process still has no token.json
        // and will have to run this whole interactive browser flow again.
        // Reporting "Authentication successful!" here would tell the caller
        // persistent offline access exists when it does not — the exact
        // failure mode of issue #115. Fail loudly instead of degrading to a
        // silently-temporary access-token-only client. Consent was already
        // forced above, so this means Google still didn't mint one — revoking
        // access is the only remaining lever.
        throw new Error('Google did not return a refresh token, so persistent offline access ' +
            'could not be saved, even with re-consent requested. Revoke access for this app at ' +
            'https://myaccount.google.com/permissions and run `google-tools-mcp auth` again.');
    }
    await saveCredentials(oAuth2Client);
    const granted = oAuth2Client.credentials.scopes ?? [];
    const missing = requestedScopes.filter(scope => !granted.includes(scope));
    if (missing.length) {
        const services = Object.keys(SERVICE_SCOPES).filter(key => SERVICE_SCOPES[key].some(scope => missing.includes(scope)));
        const message = 'Consent omitted requested permissions for ' + services.join(', ') + '.';
        if (service) throw new Error(message);
        logger.warn("Google authorization warning:", message);
    } else logger.info('Authentication successful!');
    return oAuth2Client;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
export { getTokenPath, getConfigDir, getOAuthCallbackPort, SCOPES };

export async function authorize() {
    if (process.env.SERVICE_ACCOUNT_PATH) {
        logger.info('Service account path detected. Attempting service account authentication...');
        return authorizeWithServiceAccount();
    }
    logger.info('Attempting OAuth 2.0 authentication...');
    const client = await loadSavedCredentialsIfExist();
    if (client) {
        // Proactively refresh to verify the token is still valid
        try {
            logger.info('Refreshing access token...');
            const saved = client.credentials;
            const { credentials } = await client.refreshAccessToken();
            const scopes = credentials.scope?.trim().split(/\s+/).filter(Boolean) ?? saved.scopes;
            client.reloadGrant = async () => {
                const updated = await loadSavedCredentialsIfExist();
                if (!updated) return false;
                client.setCredentials(updated.credentials);
                client.grantedScopes = updated.credentials.scopes;
                return true;
            };
            client.grantedScopes = scopes;
            client.setCredentials({ ...credentials, refresh_token: credentials.refresh_token || saved.refresh_token, scopes });
            if (client.credentials.refresh_token !== saved.refresh_token || JSON.stringify(scopes && [...new Set(scopes)].sort()) !== JSON.stringify(saved.scopes && [...new Set(saved.scopes)].sort())) {
                await saveCredentials(client);
            }
            const expiryDate = credentials.expiry_date
                ? new Date(credentials.expiry_date).toISOString()
                : 'unknown';
            logger.info("Token refreshed successfully. Expires:", expiryDate);
            return client;
        } catch (err) {
            const isInvalidGrant = err.message?.includes('invalid_grant') ||
                err.response?.data?.error === 'invalid_grant';
            if (isInvalidGrant) {
                throw publicError('The saved Google refresh token has expired or been revoked. Run npx google-tools-mcp auth in a terminal.');
            }
            logger.error('Token refresh failed:', err.message || err);
            throw err;
        }
    }
    throw publicError('No usable Google refresh token. Run npx google-tools-mcp auth in a terminal.');
}

async function consentScopes(service) {
    if (service !== undefined && !Object.hasOwn(SERVICE_SCOPES, service)) {
        throw new Error('Choose a service: ' + Object.keys(SERVICE_SCOPES).join(', '));
    }
    if (service === undefined) return configuredScopes();
    const saved = await loadSavedCredentialsIfExist();
    const granted = saved?.credentials.scopes ?? [];
    const requested = requestedScopes(service);
    const missing = requested.filter(scope => !granted.includes(scope));
    // A fully granted service may still need a new token after revocation.
    return missing.length ? missing : requested;
}

export async function runAuthFlow(service) {
    return authenticate(await consentScopes(service), service);
}

const FLOW_TTL = 60 * 60_000;
const flowName = /^oauth-[a-f0-9]{48}\.json$/;

function parseFlow(data) {
    const record = JSON.parse(data);
    if (typeof record?.redirectUri !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(record.redirectUri)
        || !URL.canParse(record.redirectUri) || !Number.isSafeInteger(record.expiresAt) || record.expiresAt > Date.now() + FLOW_TTL
        || ![record.state, record.verifier].every(value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value))
        || typeof record.clientId !== 'string' || !Array.isArray(record.scopes)
        || !record.scopes.every(scope => typeof scope === 'string')) throw new Error('Invalid pending authorization.');
    return record;
}

async function sweepFlows(dir) {
    for (const name of await fs.readdir(dir)) {
        const file = path.join(dir, name);
        try {
            if (flowName.test(name)) {
                // An active fallback writer holds its temporary file until publication finishes.
                const writing = await fs.stat(file + '.tmp').catch(error => { if (error.code !== 'ENOENT') throw error; });
                if (writing && Date.now() - writing.mtimeMs < FLOW_TTL) continue;
                const data = await fs.readFile(file, 'utf8');
                try { if (parseFlow(data).expiresAt > Date.now()) continue; } catch {}
            } else if (!name.endsWith('.tmp') || !flowName.test(name.slice(0, -4))
                || Date.now() - (await fs.stat(file)).mtimeMs < FLOW_TTL) continue;
            await fs.unlink(file);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
}

async function writeExclusive(file, payload) {
    const handle = await fs.open(file, 'wx', 0o600);
    try {
        try {
            await handle.writeFile(payload);
            await handle.sync();
        } finally { await handle.close(); }
    } catch (error) {
        await fs.unlink(file).catch(() => {});
        throw error;
    }
}

export async function startRemoteAuth(service) {
    const scopes = await consentScopes(service);
    const { client_id, client_secret } = await loadClientSecrets();
    const redirectUri = 'http://127.0.0.1:' + (getOAuthCallbackPort() || randomInt(49152, 65536));
    const client = new OAuth2Client(client_id, client_secret, redirectUri);
    const state = randomBytes(32).toString('base64url');
    const { verifier, challenge } = createPkcePair();
    const flowId = randomBytes(24).toString('hex');
    const url = authorizationUrl(client, scopes, state, challenge);
    const record = { clientId: client_id, state, verifier, redirectUri, scopes, service, expiresAt: Date.now() + FLOW_TTL };
    const dir = getConfigDir();
    const file = path.join(dir, 'oauth-' + flowId + '.json');
    const temporary = file + '.tmp';
    const payload = JSON.stringify(record);
    try {
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        await fs.chmod(dir, 0o700);
        await sweepFlows(dir);
        await writeExclusive(temporary, payload);
        try {
            await fs.link(temporary, file);
        } catch (error) {
            if (!['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS'].includes(error.code)) throw error;
            await writeExclusive(file, payload);
        } finally { await fs.unlink(temporary).catch(() => {}); }
    } catch {
        throw new Error('Cannot save pending authorization. Check profile storage and run auth start again.');
    }
    return { authorizationUrl: url, flowId, expiresAt: new Date(record.expiresAt).toISOString() };
}

export async function completeRemoteAuth(flowId, callback) {
    if (!/^[a-f0-9]{48}$/.test(flowId)) throw new Error('Invalid flow ID. Use the ID from auth start.');
    const file = path.join(getConfigDir(), 'oauth-' + flowId + '.json');
    const unavailable = new Error('Flow already used or unknown in this profile. Run auth start again.');
    let data;
    try { data = await fs.readFile(file, 'utf8'); } catch (error) {
        if (error.code === 'ENOENT') throw unavailable;
        throw new Error('Cannot read pending authorization. Run auth start again.');
    }
    let record;
    try { record = parseFlow(data); } catch {
        await fs.rm(file, { force: true }).catch(() => {});
        throw new Error('Invalid pending record. Run auth start again.');
    }
    const elapsed = Date.now() - record.expiresAt;
    if (elapsed >= 0) {
        await fs.rm(file, { force: true });
        const minutes = Math.floor(elapsed / 60_000);
        const age = minutes === 0 ? 'less than a minute' : minutes + (minutes === 1 ? ' minute' : ' minutes');
        throw new Error('Authorization link expired ' + age + ' ago. Run auth start again for a new link.');
    }
    let url;
    try { url = new URL(callback.trim()); } catch {}
    const expected = new URL(record.redirectUri);
    if (!url || url.origin !== expected.origin || url.pathname !== expected.pathname || url.hash || url.username || url.password) {
        throw new Error('Supply the full redirect URL from this authorization.');
    }
    const params = url.searchParams;
    if (params.getAll('state').length !== 1 || !stateMatches(record.state, params.get('state'))) {
        throw new Error('Authorization state mismatch. Use the redirect for this flow ID.');
    }
    if (params.has('error') || params.getAll('code').length !== 1 || !params.get('code')) {
        throw new Error('Authorization did not return a single code. Run auth start again.');
    }
    const { client_id, client_secret } = await loadClientSecrets();
    if (client_id !== record.clientId) throw new Error('OAuth client changed. Run auth start again.');
    const client = new OAuth2Client(client_id, client_secret, record.redirectUri);
    // Only the process that removes the pending record may redeem this one-time code.
    try { await fs.unlink(file); } catch (error) {
        if (error.code === 'ENOENT') throw unavailable;
        throw new Error('Cannot consume pending authorization.');
    }
    let tokens;
    try {
        ({ tokens } = await client.getToken({ code: params.get('code'), codeVerifier: record.verifier }));
    } catch (error) {
        const reason = error?.response?.data?.error;
        const detail = typeof reason === 'string' && /^[a-z_]{1,40}$/.test(reason) ? ' (' + reason + ')' : '';
        throw new Error('Google token exchange failed' + detail + '. Run auth start again.');
    }
    await finishConsent(client, tokens, record.scopes, record.service);
}
