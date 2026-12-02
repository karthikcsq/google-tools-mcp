import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, realpath } from 'node:fs/promises';
import { fetchLatestVersion, versionMessage, versionReport } from './updateCheck.js';
import { checkGlobalInstall } from './setupInspect.js';

const execAsync = promisify(exec);
const runCommand = async command => (await execAsync(command)).stdout;
const restart = 'Restart running MCP clients, or run google-tools-mcp restart for the shared HTTP service.';

export async function runUpdate({ installedVersion, entrypointPath, run = runCommand, fetchLatest = fetchLatestVersion,
    resolvePath = realpath, read = readFile, inspectGlobal = checkGlobalInstall }) {
    const latestVersion = await fetchLatest({ currentVersion: installedVersion });
    const report = versionReport(installedVersion, latestVersion);
    if (!latestVersion) throw new Error(versionMessage(report));
    if (!report.updateAvailable) return versionMessage(report);

    const target = `google-tools-mcp@${latestVersion}`;
    const activePath = await resolvePath(entrypointPath);
    if (activePath.split(path.sep).includes('_npx')) {
        return `Installed ${installedVersion}; available ${latestVersion}. Launch with npx -y ${target}. ${restart}`;
    }
    const global = await inspectGlobal({ run });
    if (!global.indexPath || path.relative(activePath, global.indexPath) !== '' ||
        path.relative(activePath, await resolvePath(global.indexPath)) !== '') {
        throw new Error('This copy is outside the active npm global installation. Update it using its original installation method.');
    }
    await run(`npm install -g ${target}`);
    const manifest = JSON.parse(await read(path.resolve(activePath, '../../package.json'), 'utf8'));
    if (manifest.version !== latestVersion) throw new Error('npm finished but the installed version does not match the requested update.');
    return `Updated google-tools-mcp ${installedVersion} -> ${manifest.version}. ${restart}`;
}
