# omegastar-zero installer

The npm package `omegastar-zero`, which provides the `omzero` command. It downloads the release binary that matches your operating system and CPU, then runs it with your arguments.

Run it once with `npx`. The server installer needs root:

```sh
sudo npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz install
```

Or install it globally with `bun add -g` or `npm install -g` and the same URL.
