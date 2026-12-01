// Keep the hook command portable and make failure propagation testable without
// pretending this dist-only package has build or typecheck work.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function npmCommand(platform = process.platform) {
    return platform === 'win32' ? 'npm.cmd' : 'npm';
}

function runNpm(args, { command = npmCommand(), spawnImpl = spawn, env = process.env } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawnImpl(command, args, { env, stdio: 'inherit', windowsHide: true });
        child.once('error', reject);
        child.once('close', (code, signal) => resolve(code === 0 ? 0 : (Number.isInteger(code) ? code : (signal ? 1 : 1))));
    });
}

/** Run release, package, and test gates in order, stopping at the first error. */
export async function runPrePushChecks({ run = runNpm } = {}) {
    for (const args of [['run', 'release:check'], ['run', 'package:check'], ['test']]) {
        // eslint-disable-next-line no-await-in-loop -- later gates are unsafe after an earlier failure.
        const code = await run(args);
        if (code !== 0) return code;
    }
    return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    runPrePushChecks().then((code) => { process.exitCode = code; }).catch((error) => {
        process.stderr.write(`prepush failed to start: ${error.message}\n`);
        process.exitCode = 1;
    });
}
