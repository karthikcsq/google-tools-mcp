import path from 'node:path';
import { runArgv } from './shellSafe.js';
import { getHttpServiceStatus } from './httpLifecycle.js';
import { readFile, realpath } from 'node:fs/promises';
import { fetchLatestVersion, versionMessage, versionReport } from './updateCheck.js';
export class UpdateError extends Error {}
const restart = 'Restart running MCP clients, or run google-tools-mcp restart for the shared HTTP service.';

export async function runUpdate({ installedVersion, entrypointPath, run = runArgv, fetchLatest = fetchLatestVersion,
    resolvePath = realpath, read = readFile, httpStatus = getHttpServiceStatus }) {
    const latestVersion = await fetchLatest({ currentVersion: installedVersion });
    const report = versionReport(installedVersion, latestVersion);
    if (!latestVersion) throw new UpdateError(versionMessage(report));
    if (!report.updateAvailable) return versionMessage(report);

    const target = `google-tools-mcp@${latestVersion}`;
    const activePath = await resolvePath(entrypointPath);
    if (activePath.split(path.sep).includes('_npx')) {
        return `Installed ${installedVersion}; available ${latestVersion}. Launch with npx -y ${target}. ${restart}`;
    }
    let prefix;
    try {
        prefix = await run(['npm', 'root', '-g']);
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 9009 || /'npm' is not recognized/i.test(error.stderr || '')) {
            throw new UpdateError('npm not found. Install npm or add it to PATH.');
        }
        throw new UpdateError('Could not determine the global npm root.');
    }
    const root = await resolvePath(prefix.trim());
    const expected = path.join(root, 'google-tools-mcp', 'dist', 'index.js');
    if (path.relative(expected, activePath)) {
        throw new UpdateError('This copy is outside the active npm global installation. Update it using its original installation method.');
    }
    try {
        await run(['npm', 'install', '-g', target]);
    } catch (error) {
        if (/\b(?:EACCES|EPERM)\b/.test([error.code, error.stderr].join(' '))) {
            throw new UpdateError("The global npm prefix isn't writable. Fix the prefix or use an elevated shell. Avoid sudo npm.");
        }
        throw new UpdateError(Number.isInteger(error.code) ? `npm install failed (exit ${error.code}).` : 'npm install failed.');
    }
    let manifest;
    try {
        manifest = JSON.parse(await read(path.resolve(activePath, '../../package.json'), 'utf8'));
    } catch {
        throw new UpdateError('Could not read the installed package manifest.');
    }
    if (manifest?.version !== latestVersion) throw new UpdateError('npm finished but the installed version does not match the requested update.');
    const service = await httpStatus().catch(() => null);
    const guidance = service?.healthy ? "Restart running MCP clients. The shared HTTP service is running old code. Run google-tools-mcp restart." : restart;
    return `Updated google-tools-mcp ${installedVersion} -> ${manifest.version}. ${guidance}`;
}
