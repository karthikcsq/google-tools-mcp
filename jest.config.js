import { statSync } from 'node:fs';

const brokerSuites = ['agentTestIntegration', 'agentTestRuntime', 'offlineAgentBackend'].map(name => {
    const file = `tests/${name}.test.js`;
    if (!statSync(new URL(file, import.meta.url), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Missing serial broker suite: ${file}`);
    }
    return `**/${file}`;
});
const shared = {
    testPathIgnorePatterns: ['/node_modules/', '/dist/'],
    transform: {},
    setupFilesAfterEnv: ['<rootDir>/tests/setup.js'],
};

/** @type {import('jest').Config} */
export default {
    // Jest awaits each runner separately. Keep detached broker startup and
    // cancellation probes out of the CPU-heavy parallel worker batch.
    projects: [
        { ...shared, displayName: 'parallel', testMatch: ['**/tests/**/*.test.js', ...brokerSuites.map(file => `!${file}`)] },
        { ...shared, displayName: 'broker', testMatch: brokerSuites, runner: '<rootDir>/tests/brokerRunner.cjs' },
    ],
    // CI shards the suite; spread the serial broker suites across shards.
    testSequencer: '<rootDir>/tests/shardSequencer.cjs',
    // Jest's 5s default is not enough for the suites that call registerAllTools()
    // (doctorSetupInspection, documentationConsistency, feedbackDraftBinding,
    // legacyAliasAuthRetry). That function dynamically imports all 12 tool
    // categories, which is roughly 180 modules; warm it takes about 750ms, but
    // against a cold filesystem cache it has been measured past 5s and timed the
    // doctor suite out with "Exceeded timeout of 5000 ms for a test."
    //
    // That is exactly the CI shape -- publish.yml and test.yml both run `npm ci`
    // and then the suite, so the cache is cold every time -- which made this a
    // release-blocking flake: it reproduced on 1 of 3 `npm ci` + `npm run test:ci`
    // cycles while never once failing across 12 consecutive warm runs.
    //
    // The module loading is legitimate work rather than a bug, so the time budget
    // is what is wrong. 30s matches the fixed MCP client connect timeout this
    // project already designs against, and still fails a genuinely hung test.
    testTimeout: 30000,
    coverageDirectory: 'coverage',
    collectCoverageFrom: [
        'dist/**/*.js',
        '!dist/index.js',
    ],
};
