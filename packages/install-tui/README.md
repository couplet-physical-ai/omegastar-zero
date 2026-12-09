# omzero-tui

The screen `omzero install` shows on the server while it sets itself up: the steps with their progress, each image
download with bytes and speed, an overall bar, a short activity log, facts about the machine, and the pairing code to
paste into the Omegastar Zero app. When setup finishes it says what to do next; when a step fails it shows the error
and how to retry.

`omzero install`, `omzero install --watch` and `omzero status --watch` start it when their output is a terminal and
`--plain` is not given. They fall back to plain lines when the binary is missing or exits with an error.

## Framework

[OpenTUI](https://github.com/sst/opentui) (`@opentui/core`): a native renderer that diffs frames and writes only the
cells that changed, with truecolor, synchronized output and terminal capability detection. The whole screen is one
renderable that paints a pure function of the setup state (`src/view.ts`) into OpenTUI's frame buffer, so the layout is
exact at every size and the same drawing code runs in tests against an in-memory grid.

Why OpenTUI over Ink: a 30-minute spike compiled an OpenTUI program with `bun build --compile` for `bun-linux-x64` from
an arm64 machine and ran it on a fresh Ubuntu 24.04 x86_64 server without bun or node, in a real `ssh -tt` session,
with its native library embedded. With that working there was no reason to give up native cell diffing for Ink's
React re-rendering of strings.

## Run

The binary reads three variables, which `omzero` sets:

| Variable | Meaning |
|---|---|
| `OMZ_TUI_URL` | the daemon, default `https://127.0.0.1:7443` |
| `OMZ_TUI_FINGERPRINT` | SHA-256 of the daemon's certificate; any other certificate is refused |
| `OMZ_TUI_SETUP_TOKEN` | the setup token; with it the state includes the pairing code |

It reads `GET /api/setup/state`, then follows `GET /api/setup/events`, reconnecting when the daemon restarts. Keys:
`q` quits (setup keeps running as `omegastar-zero.service`), `c` copies the pairing code with OSC 52. After it quits,
the code stays in the terminal on one line.

`OMZ_TUI_THEME=light|dark` overrides the terminal's reported background. `OMZ_TUI_DEMO_FACTS` (JSON) replaces the
machine facts, for screenshots.

## Motion

Things move only while work runs. A spinner turns and bars ease toward the latest real value while a step is running;
when setup waits for input, finishes or stops on an error, nothing is redrawn at all (`dev/record.ts` writes the bytes
the program sent each second, which is zero in those stretches).

## Build

```sh
bash packages/install-tui/build.sh
```

writes `dist/omzero-tui-x86_64-unknown-linux-gnu` and `dist/omzero-tui-aarch64-unknown-linux-gnu`. The release puts
each next to `omzero` in the matching Linux archive as `omzero-tui`; `omzero install` copies it to
`/usr/local/bin/omzero-tui`.

## Develop

```sh
bun install
bun test
bun run typecheck
bun dev/fake-daemon.ts --port 17443 --dir .fake            # replays a three-minute install (--kind failure, --speed 4)
env $(cat .fake/fake.env) bun src/main.ts
bun dev/frames.ts --size 100x30 --at 40,120 --text         # draws moments of the replay without a terminal
bun dev/record.ts --size 100x30 --env .fake/fake.env --shots 20:pulls --seconds 25 --png --out shots -- bun src/main.ts
```

`dev/frames.ts --png` and `dev/record.ts --png` render with xterm.js in headless Chromium (`PLAYWRIGHT_CHROMIUM` points
at a Chromium binary, `SHOT_FONT_DIR` at a folder with JetBrains Mono).
