import { describe, expect, test } from "bun:test";
import { closeSync } from "node:fs";

import { dlopen, FFIType, ptr } from "bun:ffi";

import { LISTEN_FDNAME } from "../lib/update/systemd.ts";
import { detachSteering } from "./listen.ts";

/// Socket calls for the test, the same numbers on x86_64 and aarch64 Linux.
const AF_INET = 2;
const SOCK_STREAM = 1;
const SOL_SOCKET = 1;
const SO_REUSEPORT = 15;
const SO_ATTACH_REUSEPORT_CBPF = 51;

const libc = dlopen("libc.so.6", {
  socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  setsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  bind: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  listen: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});
const call = libc.symbols;

/// A listening socket on a free loopback port with `SO_REUSEPORT`, and with the program `ret #0` when `steered`, as
/// the handover leaves its twins.
function listener(steered: boolean): number {
  const fd = call.socket(AF_INET, SOCK_STREAM, 0);
  expect(fd).toBeGreaterThan(2);
  const one = new Int32Array([1]);
  expect(call.setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, ptr(one), 4)).toBe(0);
  // sockaddr_in for 127.0.0.1, port 0.
  const addr = new Uint8Array(16);
  new DataView(addr.buffer).setUint16(0, AF_INET, true);
  addr.set([127, 0, 0, 1], 4);
  expect(call.bind(fd, ptr(addr), addr.length)).toBe(0);
  expect(call.listen(fd, 16)).toBe(0);
  if (steered) {
    // One classic BPF instruction, `ret #0`, and a sock_fprog of length 1 pointing at it.
    const program = new Uint8Array(8);
    new DataView(program.buffer).setUint16(0, 0x06, true);
    const fprog = new BigUint64Array([1n, BigInt(ptr(program))]);
    expect(call.setsockopt(fd, SOL_SOCKET, SO_ATTACH_REUSEPORT_CBPF, ptr(fprog), 16)).toBe(0);
  }
  return fd;
}

const KEPT_CHILD = new URL("./testdata/kept-child.ts", import.meta.url).pathname;

describe("the steering program on kept sockets", () => {
  test("a socket that has one loses it, once", () => {
    const fd = listener(true);
    try {
      expect(detachSteering(fd)).toBe(true);
      expect(detachSteering(fd)).toBe(false);
    } finally {
      closeSync(fd);
    }
  });

  test("a socket without one is left as it is", () => {
    const fd = listener(false);
    try {
      expect(detachSteering(fd)).toBe(false);
    } finally {
      closeSync(fd);
    }
  });

  test("the server takes it off the sockets systemd passes it", async () => {
    const fd = listener(true);
    try {
      // systemd sets LISTEN_PID to the pid of the process it starts. The shell's pid stays the server's through exec.
      const child = Bun.spawn(["sh", "-c", 'LISTEN_PID=$$ exec "$0" "$@"', process.execPath, KEPT_CHILD, "[]"], {
        stdio: ["pipe", "pipe", "inherit", fd],
        env: { ...process.env, LISTEN_FDS: "1", LISTEN_FDNAMES: LISTEN_FDNAME, NOTIFY_SOCKET: undefined, INVOCATION_ID: undefined },
        timeout: 4_000,
      });
      // The process reads its sockets before it reads a command, so its answer comes after the program is gone.
      const stdin = child.stdin as import("bun").FileSink;
      void stdin.write("take 127.0.0.9 1\n");
      void stdin.end();
      expect((await new Response(child.stdout as ReadableStream<Uint8Array>).text()).trim()).toBe("none");
      expect(await child.exited).toBe(0);
      expect(detachSteering(fd)).toBe(false);
    } finally {
      closeSync(fd);
    }
  });
});
