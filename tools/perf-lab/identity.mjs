/**
 * Litefin perf lab — "same look" check for CssPruner.
 *
 * On each route: snapshot the full computed style of every element (all
 * properties, ::before/::after too) with pruning active, put every pruned rule
 * back in place (same page, same DOM), snapshot again and report differences.
 *
 *   node tools/perf-lab/identity.mjs --build dev [--routes '#/home,#/settings'] [--profile <dir>]
 */
import os from 'node:os';
import path from 'node:path';
import { Lab, sleep } from './lab.mjs';

const argv = process.argv.slice(2);
const one = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const build = one('--build', 'dev');
const port = Number(one('--port', '8097'));
const profile = one('--profile', path.join(os.tmpdir(), 'litefin-perf-lab-profile'));
const base = `http://127.0.0.1:${port}/app/${build}/index.html`;

const COMPARE = `(() => {
    const P = window.__cssPruner;
    if (!P) return { error: 'pruner not active' };
    const skip = (p) => p.indexOf('transition') === 0 || p.indexOf('animation') === 0;
    const snap = () => {
        const els = document.querySelectorAll('html, body, body *');
        const out = new Array(els.length);
        for (let i = 0; i < els.length; i++) {
            const parts = [];
            for (const pseudo of [null, '::before', '::after']) {
                const cs = getComputedStyle(els[i], pseudo);
                let s = '';
                for (let k = 0; k < cs.length; k++) { const p = cs[k]; if (!skip(p)) s += p + ':' + cs.getPropertyValue(p) + ';'; }
                parts.push(s);
            }
            out[i] = parts;
        }
        return { els, out };
    };
    // Freeze running animations' effect on the comparison by excluding animation props (above)
    const stats = P.stats;
    const a = snap();
    P._restoreAll();
    const b = snap();
    P.refresh();
    const diffs = [];
    for (let i = 0; i < a.out.length; i++) {
        for (let k = 0; k < 3; k++) {
            if (a.out[i][k] !== b.out[i][k]) {
                const pa = a.out[i][k].split(';'), pb = b.out[i][k].split(';');
                const d = [];
                for (let j = 0; j < Math.max(pa.length, pb.length) && d.length < 4; j++) if (pa[j] !== pb[j]) d.push((pa[j] || '') + ' => unpruned ' + (pb[j] || ''));
                const el = a.els[i];
                diffs.push((el.tagName + '.' + (typeof el.className === 'string' ? el.className : '')).slice(0, 70) + ['', '::before', '::after'][k] + ' ' + d.join(' | '));
            }
        }
    }
    return { elements: a.out.length, stats, diffs: diffs.slice(0, 15), count: diffs.length };
})()`;

const lab = new Lab({ profileDir: profile, debugPort: 9900 + Math.floor(Math.random() * 90) });
await lab.launch('about:blank');
const routes = one('--routes', '#/home,#/favorites,#/search,#/settings').split(',');
let total = 0;
for (const route of routes) {
    await lab.goto(`${base}${route}`);
    await lab.waitFor(`document.querySelectorAll('.page').length > 0`, 30000);
    await sleep(7000);
    const r = await lab.eval(COMPARE);
    if (r.error) {
        console.log(route, r.error);
        continue;
    }
    total += r.count;
    console.log(`${route}: ${r.elements} elements, ${r.count} differences; pruner ${JSON.stringify(r.stats)}`);
    for (const d of r.diffs) console.log('   ', d);
}
console.log(total === 0 ? 'IDENTICAL' : `TOTAL DIFFERENCES: ${total}`);
await lab.close();
