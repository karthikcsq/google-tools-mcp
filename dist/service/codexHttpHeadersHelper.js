// Prints the authenticated header for Codex's `http_headers_helper` setting.
// The configuration stores only this executable and a protected token-file
// path; the bearer value never appears in argv, TOML, or diagnostic output.
import * as fs from 'node:fs';
import * as path from 'node:path';

function tokenFromFile(filePath) {
    if (!path.isAbsolute(String(filePath || ''))) throw new Error('A protected HTTP token path is required.');
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('HTTP token file is unsafe.');
    const token = fs.readFileSync(filePath, 'utf8').trim();
    if (!/^[A-Za-z0-9._~-]{24,512}$/.test(token)) throw new Error('HTTP token file is invalid.');
    return token;
}

function main(argv) {
    const token = tokenFromFile(argv[0]);
    process.stdout.write(`${JSON.stringify({ Authorization: `Bearer ${token}` })}\n`);
}

try { main(process.argv.slice(2)); }
catch {
    // Codex treats a failed header helper as an MCP connection failure. Do not
    // include paths or token-derived data in its stderr/log stream.
    process.exitCode = 1;
}
