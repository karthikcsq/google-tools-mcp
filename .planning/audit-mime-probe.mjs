import { buildContentDispositionHeader } from '../dist/mime.js';
import { spawnSync } from 'node:child_process';
const filename = 'Quarterly report; finance '.repeat(8) + '.pdf';
const header = buildContentDispositionHeader('attachment', filename);
const python = 'import sys,json,email.policy\nfrom email.parser import Parser\nd=json.load(sys.stdin)\nm=Parser(policy=email.policy.default).parsestr(d["header"]+"\\r\\n\\r\\n")\nprint(json.dumps({"expected":d["filename"],"parsed":m.get_filename(),"equal":m.get_filename()==d["filename"],"header":d["header"]}))';
const result = spawnSync('python', ['-c', python], { input: JSON.stringify({ filename, header }), encoding: 'utf8', windowsHide: true, timeout: 10000 });
process.stdout.write(result.stdout || result.stderr);
process.exitCode = result.status ?? 1;
