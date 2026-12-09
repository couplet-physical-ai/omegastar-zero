# omzero-tui

The screen `omzero install` shows on the server while it sets itself up.
On top, in a frame, is the pairing code to paste into the Omegastar Zero app.
Below it come the steps with their progress, each image download with its bytes and speed, an overall bar, a short activity log and facts about the machine.
It ends with what to do next.
If a step fails, it shows the error and how to retry.

`omzero install`, `omzero install --watch` and `omzero status --watch` start it when their output is a terminal.
`--plain` keeps the plain lines.
They also fall back to plain lines when the binary is missing or exits with an error.

## Framework

[OpenTUI](https://github.com/sst/opentui) (`@opentui/core`) draws the screen.
Its native renderer diffs frames and writes only the cells that changed, with truecolor and synchronized output.
The whole screen is one renderable that paints a pure function of the setup state (`src/view.ts`) into OpenTUI's frame buffer.
So the layout is exact at every size, and tests run the same drawing code against an in-memory grid.

Why OpenTUI and not Ink: a 30-minute spike settled it.
`bun build --compile --target=bun-linux-x64` on an arm64 machine produced a binary with OpenTUI's native library inside.
That binary ran on a fresh Ubuntu 24.04 x86_64 server without bun or node, in a real `ssh -tt` session.
With that working, there was no reason to trade native cell diffing for Ink's React re-rendering of strings.

## Run

The binary reads three variables, which `omzero` sets:

| Variable | Meaning |
|---|---|
| `OMZ_TUI_URL` | the daemon, default `https://127.0.0.1:7443` |
| `OMZ_TUI_FINGERPRINT` | SHA-256 of the daemon's certificate; any other certificate is refused |
| `OMZ_TUI_SETUP_TOKEN` | the setup token; with it the state includes the pairing code |

It reads `GET /api/setup/state`, then follows `GET /api/setup/events` and reconnects when the daemon restarts.
`q` quits while setup keeps running as `omegastar-zero.service`.
`c` copies the pairing code with OSC 52.
After the screen closes, the code stays in the terminal on one line.

`OMZ_TUI_THEME=light|dark` overrides the background the terminal reports.
`COLORTERM` does not survive ssh or sudo, so the screen often runs on terminals that look like 256-colour ones.
Then every colour comes from a curated part of the xterm palette, bars are one colour and the wordmark is two-tone.
`OMZ_TUI_COLORS=256` forces that, and `OPENTUI_FORCE_TRUECOLOR=1` forces truecolor.
`OMZ_TUI_DEMO_FACTS` (JSON) replaces the machine facts, for screenshots.

## Motion

Things move only while work runs.
A spinner turns and bars ease toward the latest real value while a step is running.
When setup waits for input, finishes or stops on an error, nothing is redrawn at all.
`dev/record.ts` writes the bytes the program sent each second, and those stretches show zero.

## Build

```sh
bash packages/install-tui/build.sh
```

This writes `dist/omzero-tui-x86_64-unknown-linux-gnu` and `dist/omzero-tui-aarch64-unknown-linux-gnu`.
The release puts each one next to `omzero` in the matching Linux archive, named `omzero-tui`.
`omzero install` copies it to `/usr/local/bin/omzero-tui`.

## Develop

```sh
bun install
bun test
bun run typecheck
bun dev/fake-daemon.ts --port 17443 --dir .fake            # replays a three-minute install (--kind failure, --speed 4)
env $(cat .fake/fake.env) bun src/main.ts
bun dev/frames.ts --size 100x30 --at 40,120 --text         # draws moments of the replay without a terminal
dev/capture.sh dist/omzero-tui-aarch64-unknown-linux-gnu 100x30 success 17501 shots "30:pulls,85:waiting" 185
bun dev/web-shot.ts --url "https://127.0.0.1:17443/install#t=…" --shots 20:pulls --out shots
```

`dev/frames.ts --png`, `dev/capture.sh` and `dev/record.ts --png` render with xterm.js in headless Chromium.
`PLAYWRIGHT_CHROMIUM` points at a Chromium binary and `SHOT_FONT_DIR` at a folder with JetBrains Mono.
