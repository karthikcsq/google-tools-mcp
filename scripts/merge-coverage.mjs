import { readFile } from 'node:fs/promises';

import coverage from 'istanbul-lib-coverage';
import report from 'istanbul-lib-report';
import reporters from 'istanbul-reports';

const files = process.argv.slice(2);
if (files.length === 0) throw new Error('Provide the coverage JSON files to merge.');

const coverageMap = coverage.createCoverageMap();
for (const file of files) {
    coverageMap.merge(JSON.parse(await readFile(file, 'utf8')));
}

const context = report.createContext({ dir: 'coverage', coverageMap });
for (const format of ['json', 'lcov', 'text', 'clover']) {
    reporters.create(format).execute(context);
}
