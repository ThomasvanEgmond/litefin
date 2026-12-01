/**
 * Litefin perf lab — report on a saved trace (e.g. from tv-browser.mjs recordings).
 *
 *   node tools/perf-lab/analyse-trace.mjs dist/tv-test/recordings/trace-....json
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Lab } from './lab.mjs';
import { sessionReport } from './motion-lib.mjs';

const file = process.argv[2];
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const ev = Array.isArray(raw) ? raw : raw.traceEvents;
const lab = new Lab({
    profileDir: path.join(os.tmpdir(), 'litefin-trace-analyse'),
    debugPort: 9600 + Math.floor(Math.random() * 50)
});
await lab.launch('about:blank');
try {
    for (const line of await sessionReport(lab, ev)) console.log(line);
} finally {
    await lab.close();
}
