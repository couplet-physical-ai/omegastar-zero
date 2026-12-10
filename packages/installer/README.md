# omegastar-zero installer

The npm package `omegastar-zero`, which provides the `omzero` command. It downloads the release binary that matches your operating system and CPU, then runs it with your arguments.

Run it once with `npx`. The server installer needs root:

```sh
sudo npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz install
```

Or install it globally with `bun add -g` or `npm install -g` and the same URL.

The downloaded build is cached in `~/.cache/omegastar-zero/bin/<version>/` and checked against the release's `SHA256SUMS` on every run; a cached build that no longer matches is downloaded again. `omzero install --refresh` (or `omzero --refresh <command>`) downloads it again regardless. When the release cannot be reached, the cached build runs.
