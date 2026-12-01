import { describe, expect, it } from '@jest/globals';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import prettier from 'prettier';
import { distributionTagForVersion } from '../scripts/check-release.mjs';
import { runPrePushChecks } from '../scripts/run-prepush.mjs';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const execFileAsync = promisify(execFile);
const lintStagedBin = path.join(repoRoot, 'node_modules', 'lint-staged', 'bin', 'lint-staged.js');
const prettierBin = path.join(repoRoot, 'node_modules', 'prettier', 'bin', 'prettier.cjs');

async function run(command, args, cwd, env = process.env) {
    return execFileAsync(command, args, { cwd, env: { ...env, HUSKY: '0' } });
}

describe('quality and release plumbing', () => {
    it('formats only staged files and keeps unrelated unstaged edits intact', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-lint-staged-'));
        try {
            await run('git', ['init'], root);
            await run('git', ['config', 'user.name', 'Quality Test'], root);
            await run('git', ['config', 'user.email', 'quality@example.test'], root);
            await run('git', ['config', 'commit.gpgsign', 'false'], root);
            await fs.writeFile(path.join(root, 'README.md'), 'baseline\n');
            await fs.writeFile(path.join(root, 'draft.js'), "const draft = 'baseline';\n");
            await run('git', ['add', 'README.md', 'draft.js'], root);
            await run('git', ['commit', '-m', 'baseline'], root);

            await fs.writeFile(path.join(root, 'staged.js'), 'const staged={a:1};\n');
            await run('git', ['add', 'staged.js'], root);
            const unstaged = 'const draft = { untouched : true};\n';
            await fs.writeFile(path.join(root, 'draft.js'), unstaged);
            await fs.writeFile(path.join(root, '.lintstagedrc.cjs'), "module.exports = { '*.js': ['node format-staged.cjs'] };\n");
            await fs.writeFile(path.join(root, 'format-staged.cjs'), [
                "const { execFileSync } = require('node:child_process');",
                "execFileSync(process.execPath, [process.env.PRETTIER_BIN, '--write', ...process.argv.slice(2)], { stdio: 'inherit' });",
                '',
            ].join('\n'));

            await run(process.execPath, [lintStagedBin, '--config', '.lintstagedrc.cjs', '--quiet'], root, {
                ...process.env,
                PRETTIER_BIN: prettierBin,
            });

            const { stdout: stagedDiff } = await run('git', ['diff', '--cached', '--', 'staged.js'], root);
            expect(stagedDiff).toContain('const staged = { a: 1 };');
            expect(await fs.readFile(path.join(root, 'draft.js'), 'utf8')).toBe(unstaged);
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    it('leaves a no-Git consumer prepare step successful without development dependencies', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-consumer-prepare-'));
        try {
            const packageJson = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
            await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
                name: 'no-git-consumer', private: true, scripts: { prepare: packageJson.scripts.prepare },
            }));
            const source = packageJson.scripts.prepare.match(/^node -e "([\s\S]*)"$/)?.[1];
            expect(source).toBeTruthy();
            await expect(execFileAsync(process.execPath, ['-e', source], {
                cwd: root, env: { ...process.env, HUSKY: '1' },
            })).resolves.toBeDefined();
            await expect(fs.access(path.join(root, '.husky'))).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    it('stops the pre-push gate at the first failing check and returns its failure code', async () => {
        const calls = [];
        const code = await runPrePushChecks({
            run: async (args) => {
                calls.push(args);
                return args[1] === 'package:check' ? 23 : 0;
            },
        });
        expect(code).toBe(23);
        expect(calls).toEqual([['run', 'release:check'], ['run', 'package:check']]);
    });

    it('routes only SemVer prereleases to next, including stable build metadata', () => {
        expect(distributionTagForVersion('4.0.0')).toBe('latest');
        expect(distributionTagForVersion('4.0.0+build-tag')).toBe('latest');
        expect(distributionTagForVersion('4.0.0-rc.1')).toBe('next');
        expect(() => distributionTagForVersion('4.0.0-01')).toThrow(/Invalid Semantic Version/);
    });

    it('keeps generated inventories and planning worktrees out of formatter input', async () => {
        const ignorePath = path.join(repoRoot, '.prettierignore');
        const [planning, inventory] = await Promise.all([
            prettier.getFileInfo(path.join(repoRoot, '.planning', 'worktrees', 'quality', 'draft.js'), { ignorePath }),
            prettier.getFileInfo(path.join(repoRoot, 'tests', 'fixtures', 'mcp-migration-inventory.json'), { ignorePath }),
        ]);
        expect(planning.ignored).toBe(true);
        expect(inventory.ignored).toBe(true);
    });
});
