/**
 * Litefin perf lab — open a build in a visible Chrome window that behaves like a TV.
 *
 * Tizen 9 user agent, 1920x1080 viewport, software raster and CPU throttling (default 8x,
 * roughly a Samsung QN90D), with Chrome's FPS meter on. Use the keyboard as the remote:
 * arrows = D-pad, Enter = OK, Escape/Backspace = Back. Close the window to stop.
 *
 *   node tools/perf-lab/tv-browser.mjs [--url http://127.0.0.1:8097/app/perf/index.html] [--cpu 8] [--no-fps]
 *       [--profile <dir>]   (separate profiles keep separate logins/settings)
 *
 * Serve builds first, e.g.:
 *   node tools/perf-lab/mock-server.mjs --quiet --app perf=dist/tv-test/perf --app upstream=dist/tv-test/upstream
 * then log in to your own Jellyfin server inside the window (the mock API is not used).
 */
import os from 'node:os';
import path from 'node:path';
import { Lab } from './lab.mjs';

const argv = process.argv.slice(2);
const one = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const url = one('--url', 'http://127.0.0.1:8097/app/perf/index.html');
const cpu = Number(one('--cpu', '8'));
const profile = one('--profile', path.join(os.homedir(), '.litefin-tv-browser'));

const lab = new Lab({
    profileDir: profile,
    debugPort: 9450 + Math.floor(Math.random() * 40),
    headless: false,
    appWindow: true,
    cpu
});
await lab.launch(url);
if (!argv.includes('--no-fps')) {
    try {
        await lab.cdp.send('Overlay.enable');
        await lab.cdp.send('Overlay.setShowFPSCounter', { show: true });
    } catch (e) {
        console.log('FPS meter not available:', e.message);
    }
}
console.log(`TV window open: ${url}`);
console.log(`CPU ${cpu}x slower, Tizen 9 user agent, 1920x1080. Arrows = D-pad, Enter = OK, Esc/Backspace = Back.`);
console.log('Close the window (Alt+F4) to stop.');
await new Promise((resolve) => {
    lab.cdp.ws.addEventListener('close', resolve);
    lab.proc.on('exit', resolve);
});
process.exit(0);
