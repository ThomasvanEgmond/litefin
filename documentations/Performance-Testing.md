# Performance Testing

How the TV performance work (#689-#706) was measured, and how to measure a change yourself. The short version: count
how often the **screen** shows the same image twice while something moves, check that the display runs at 60 Hz, and
always compare the same build in both orders.

## Why not the in-app FPS counter

The performance overlay (Settings > Debug) counts `requestAnimationFrame` callbacks. That is how often the app's own
code gets to run, not what reaches the screen:

- **It cannot see 50 Hz.** After a cold boot, standby or 25/50 fps video, Samsung TVs show the app at 50 Hz while the
  browser keeps rendering at 60. One in six frames never reaches the screen, and the overlay still says 60. This was
  the "sometimes smooth, sometimes not" problem behind #596.
- **It does not see compositor motion.** Scrolling on TVs now runs as compositor animations. The screen can be smooth
  while the main thread is busy, so a lower FPS number does not have to mean visible stutter, and the other way round.
- **An average hides hitches.** 43 fps with a steady rhythm and 43 fps with a hiccup on every key press look the same.
- **It adds work itself.** It runs a callback every frame, and in full mode redraws its graph every third frame.

It is still useful as a rough indication, but for A/B decisions use the method below.

## What to measure: repeated frames during motion

The browser can record a trace with a timestamp for every frame the display actually showed. These timestamps line up
with the display refresh, so each refresh slot either got a new frame or it did not. An empty slot while something is
moving means the screen showed the previous image again: a visible hitch.

- **Repeated frames** = empty refresh slots / all refresh slots, counted only from a key press until the motion is over
  (idle time is not a hitch). Lower is better. This is the main number in all the PRs.
- **Worst in a row**: 2 = one image shown twice, 3 = shown three times, etc.
- **Chrome dropped / partial**: Chrome's own verdict per frame. Dropped = never shown. Partial = shown without the main
  thread's update (the compositor moved on, the page content was late).
- **Long tasks**: main-thread tasks over 50 ms during motion.

## Setup on a Samsung TV

1. Developer Mode on the TV (Apps, type `12345`), with the IP of your computer as host.
2. Install the app from your computer (Tizen Studio / `sdb install`), then:

```sh
sdb connect <tv-ip>
sdb shell 0 debug LitefinApp.Litefin      # prints "... port: <n>"
sdb forward tcp:<n> tcp:<n>
```

The app now runs with a DevTools port on `127.0.0.1:<n>`. Every debug launch gets a new port. Close Chrome's DevTools
(`chrome://inspect`) before measuring: only one client can attach, and DevTools costs frames too.

Other platforms (webOS through `ares-inspect`, desktop Chromium with `--remote-debugging-port`, Android WebView through
`adb forward`) should work the same way as long as they give a DevTools port, but only the Samsung TV was tested.

## Running `scripts/framecheck.mjs`

Node 22+, nothing to install. It works on the screen the app is on, so navigate there first (or pass `--route`).

```sh
# Is the display at 60 Hz?
node scripts/framecheck.mjs --port <n> --hz-only

# Library grid: 10 presses down, 10 up, 175 ms apart, 3 runs (default)
node scripts/framecheck.mjs --port <n> --label films

# Home, sideways in a row
node scripts/framecheck.mjs --port <n> --keys r9,l9 --label sideways

# Home, single hops between rows (one press, then the glide ends)
node scripts/framecheck.mjs --port <n> --keys d4,u4 --gap 1200 --label hops

# A held button (Samsung remotes repeat every ~140 ms, whether the app keeps up or not)
node scripts/framecheck.mjs --port <n> --keys d12,u12 --gap 140 --hold --label held
```

Each burst prints one line, and the end a total. This one is from a saved trace of the Films library on my TV during
the work (before the library PRs):

```
keys 20 | repeated 49/333 slots = 14.7%, worst 3 in a row | chrome dropped 1.6% partial 56.6% | long tasks 23 (longest 85 ms) | 60 Hz
```

`--out results.jsonl` appends one JSON line per burst, `--save <prefix>` keeps the traces, and
`--trace <file>` analyses a saved trace again.

## Getting numbers you can trust

- **Check 60 Hz first.** At 50 Hz every number is ~17% worse. The script checks this itself and stops (override with
  `--force`). On Samsung TVs the "Keep the Display at 60 Hz" setting handles it; any 24/30/60 fps video also switches
  it back.
- **The TV is noisy.** On my QN90D a tiny test square moving on its own already showed 0-12% repeated frames, depending
  on the TV's state. So compare A and B in one session, in both orders (A B B A), 2-3 runs each, and only trust
  differences that show up in every round.
- **Short bursts.** Long or busy traces silently lose the compositor's frame events on the TV. Keep a burst at about 12
  presses or less; the script traces every burst separately.
- **Ending a trace causes a hitch** of ~100 ms. The script waits after each burst so that is not counted.
- **Press at the real tempo.** People press every ~150-200 ms or hold the button. One key per new process (~350 ms) is
  too slow to show the problems.
- **Test the settings people use**, not only the defaults (card scaling off, Classic layout, Low VRAM...).
- **Check the build.** After installing, check that a string from your change is in the loaded scripts before measuring.
- **Judge by eye at the end.** Twice in this work a better number came with a worse picture (for example holding focus
  transitions until the glide ended: frame times improved, repeated frames went from 8% to 22%). The numbers say where
  to look; the eye decides.

## Reference numbers (Samsung QN90D, Tizen 9)

From the start of this work to the merged PRs, repeated frames during motion:

| Scenario                   | Before | After  |
| -------------------------- | ------ | ------ |
| Home, hops between rows    | ~21%   | 2.5-4% |
| Home, sideways in a row    | ~16%   | 6-9%   |
| Films library, up and down | ~15%   | 2-5%\* |

\* The Films test changed along the way, so that one is only a rough comparison.

Older engines (for example Tizen 5.5 / Chromium 69) may not have every trace event. The script then falls back to
compositor draw events and says so in its output (`[from DrawFrame]`); those numbers are less exact and were not
compared against the TV.
