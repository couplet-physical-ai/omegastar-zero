#!/usr/bin/env node
import { constants } from "node:os";
import { ensureBinary, packageVersion, run } from "../lib/omzero.js";

try {
  const binary = await ensureBinary({
    version: packageVersion(),
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    log: (line) => process.stderr.write(`${line}\n`),
  });
  const { code, signal } = await run(binary, process.argv.slice(2));
  process.exitCode = signal ? 128 + (constants.signals[signal] ?? 0) : code;
} catch (error) {
  process.stderr.write(`omegastar-zero: ${error.message}\n`);
  process.exitCode = 1;
}
