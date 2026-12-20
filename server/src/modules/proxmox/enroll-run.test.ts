// Runs the rendered `enroll.sh` under bash against a stand-in Proxmox node and a stand-in server.
// The node is a `pveum` on PATH that keeps users, roles, tokens and ACLs as files and logs every call.
// Its `/etc/pve` is a copy in a temporary directory. The server is a TLS listener on 127.0.0.1 whose key the script pins.
// A run that cannot reach or trust the server must change nothing, and a failed post-back must leave a working
// enrollment working.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { script, spkiPin } from "./enroll.ts";

const PVEUM = `#!/bin/bash
# A stand-in for pveum: users, roles, tokens and ACLs are files in $FAKE_PVE, and every call is logged.
# A call whose arguments contain $FAKE_PVE_FAIL fails.
set -u
s=$FAKE_PVE
printf 'pveum %s\\n' "$*" >>"$s/calls"
no() {
	echo "$*" >&2
	exit 255
}
fails=\${FAKE_PVE_FAIL:-}
if [ -n "$fails" ]; then
	case "$*" in
	*"$fails"*) no "failed on purpose" ;;
	esac
fi
case "$1 $2" in
"role add")
	[ ! -e "$s/role.$3" ] || no "role '$3' already exists"
	printf '%s\\n' "$5" >"$s/role.$3"
	;;
"role modify")
	[ -e "$s/role.$3" ] || no "role '$3' does not exist"
	printf '%s\\n' "$5" >"$s/role.$3"
	;;
"role delete")
	[ -e "$s/role.$3" ] || no "role '$3' does not exist"
	rm -f "$s/role.$3" "$s"/acl.*".$3"
	;;
"user add")
	[ ! -e "$s/user.$3" ] || no "user '$3' already exists"
	echo enabled >"$s/user.$3"
	;;
"user modify")
	[ -e "$s/user.$3" ] || no "user '$3' does not exist"
	echo enabled >"$s/user.$3"
	;;
"user delete")
	[ -e "$s/user.$3" ] || no "user '$3' does not exist"
	rm -f "$s/user.$3" "$s/token.$3!"* "$s/acl.users.$3."* "$s/acl.tokens.$3!"*
	;;
"user token")
	case "$3" in
	add)
		[ -e "$s/user.$4" ] || no "user '$4' does not exist"
		[ ! -e "$s/token.$4!$5" ] || no "token '$5' already exists"
		secret=$(cat /proc/sys/kernel/random/uuid)
		printf '%s\\n' "$secret" >"$s/token.$4!$5"
		printf '{"full-tokenid":"%s!%s","info":{"privsep":"1"},"value":"%s"}\\n' "$4" "$5" "$secret"
		;;
	list)
		[ -e "$s/user.$4" ] || no "user '$4' does not exist"
		out=
		for f in "$s/token.$4!"*; do
			[ -e "$f" ] || continue
			out="$out\${out:+,}{\\"comment\\":\\"Omegastar Zero\\",\\"expire\\":0,\\"privsep\\":1,\\"tokenid\\":\\"\${f##*!}\\"}"
		done
		printf '[%s]\\n' "$out"
		;;
	remove)
		[ -e "$s/token.$4!$5" ] || no "token '$5' does not exist"
		rm -f "$s/token.$4!$5" "$s/acl.tokens.$4!$5."*
		;;
	*) no "unknown token command $3" ;;
	esac
	;;
"acl modify")
	kind=\${4#--}
	[ -e "$s/\${kind%s}.$5" ] || no "$5 does not exist"
	[ -e "$s/role.$7" ] || no "role '$7' does not exist"
	touch "$s/acl.$kind.$5.$7"
	;;
"acl delete") rm -f "$s/acl.\${4#--}.$5.$7" ;;
*) no "pveum: unknown command $*" ;;
esac
`;

const PVESH = `#!/bin/bash
printf 'pvesh %s\\n' "$*" >>"$FAKE_PVE/calls"
exit 255
`;

const ID = `#!/bin/sh
if [ "$1" = -u ]; then echo 0; else exec /usr/bin/id "$@"; fi
`;

const PRIVS = "Sys.Audit,Sys.Syslog,VM.Audit,Datastore.Audit,Pool.Audit,SDN.Audit";
const ROLE = "OMZMonitor";

interface Cert {
  cert: string;
  key: string;
  der: Uint8Array;
}

let root = "";
let bin = "";
let serverCert: Cert;
let otherCert: Cert;
let nodeCerts: Record<string, string> = {};

function selfSigned(name: string): Cert {
  const dir = mkdtempSync(join(root, "cert-"));
  const made = Bun.spawnSync(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      join(dir, "key.pem"),
      "-out",
      join(dir, "cert.pem"),
      "-subj",
      `/CN=${name}`,
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-days",
      "2",
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 30_000 },
  );
  if (made.exitCode !== 0) throw new Error(`openssl failed: ${made.stderr.toString()}`);
  const cert = readFileSync(join(dir, "cert.pem"), "utf8");
  return { cert, key: readFileSync(join(dir, "key.pem"), "utf8"), der: new Uint8Array(new X509Certificate(cert).raw) };
}

/** What the fake server answers to `POST /api/v1/proxmox/enroll`. */
type Answer = (body: Record<string, unknown>) => Response;

const posts: Record<string, unknown>[] = [];
let answer: Answer = () => Response.json({}, { status: 500 });
let server: ReturnType<typeof Bun.serve> | undefined;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "omz-enroll-run-"));
  bin = join(root, "bin");
  mkdirSync(bin);
  for (const [name, text] of [
    ["pveum", PVEUM],
    ["pvesh", PVESH],
    ["id", ID],
  ] as const) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  serverCert = selfSigned("omz");
  otherCert = selfSigned("someone-else");
  nodeCerts = { "pve-1": selfSigned("pve-1").cert, "pve-2": selfSigned("pve-2").cert };
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: serverCert.cert, key: serverCert.key },
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/api/v1/proxmox/enroll.sh") {
        return new Response("#!/bin/bash\n", { headers: { "content-type": "text/x-shellscript" } });
      }
      if (request.method === "POST" && path === "/api/v1/proxmox/enroll") {
        const body = (await request.json()) as Record<string, unknown>;
        posts.push(body);
        return answer(body);
      }
      return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
    },
  });
});

afterAll(() => {
  void server?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

/** A node `pve-1` of the two-node cluster `omzlab`: its `/etc/pve` copy and its pveum state. */
interface Node {
  pve: string;
  state: string;
}

let node: Node;

beforeEach(() => {
  posts.length = 0;
  answer = () => Response.json({}, { status: 500 });
  const dir = mkdtempSync(join(root, "node-"));
  const pve = join(dir, "pve");
  for (const [name, cert] of Object.entries(nodeCerts)) {
    mkdirSync(join(pve, "nodes", name), { recursive: true });
    writeFileSync(join(pve, "nodes", name, "pve-ssl.pem"), cert);
  }
  symlinkSync("nodes/pve-1", join(pve, "local"));
  writeFileSync(join(pve, "corosync.conf"), "totem {\n  cluster_name: omzlab\n}\n");
  const state = join(dir, "state");
  mkdirSync(state);
  writeFileSync(join(state, "calls"), "");
  node = { pve, state };
});

const fingerprint = (pem: string): string => new X509Certificate(pem).fingerprint256;
const port = (): number => server?.port ?? 0;
const ours = (): string => `https://127.0.0.1:${port()}`;

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const free = probe.port;
  probe.stop(true);
  return free;
}

/** The script for a server at `url` with `pin`, reading the node's `/etc/pve` copy. */
function rendered(url: string, pin: string | null): string {
  return script({ url, pin }).replaceAll("/etc/pve", node.pve);
}

interface Run {
  status: number;
  out: string;
  err: string;
}

/** Runs `text` as `curl … | bash -s -- <args>` does; a pveum call containing `failOn` fails. */
async function run(text: string, args: string[], failOn = ""): Promise<Run> {
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    FAKE_PVE: node.state,
    HOME: root,
    LANG: "C",
  };
  if (failOn !== "") env.FAKE_PVE_FAIL = failOn;
  const proc = Bun.spawn(["bash", "-s", "--", ...args], {
    stdin: new Blob([text]),
    stdout: "pipe",
    stderr: "pipe",
    env,
    timeout: 4_000,
  });
  const [out, err, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { status, out, err };
}

const enroll = (text: string, failOn = ""): Promise<Run> =>
  run(text, ["ABCDE-12345", "--url", "https://10.0.0.11:8006"], failOn);

/** The node's users, roles, tokens (with their secrets) and ACLs. */
function snapshot(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(node.state).toSorted()) {
    if (name !== "calls") files[name] = readFileSync(join(node.state, name), "utf8");
  }
  return files;
}

function calls(): string[] {
  return readFileSync(join(node.state, "calls"), "utf8").split("\n").filter(Boolean);
}

/** Every call that changes the node: anything but listing tokens. */
const writes = (): string[] => calls().filter((line) => !line.startsWith("pveum user token list"));

/** The node's tokens of omz@pve by id, each with its secret. */
function tokens(): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [name, content] of Object.entries(snapshot())) {
    if (name.startsWith("token.omz@pve!")) found[name.slice("token.omz@pve!".length)] = content.trim();
  }
  return found;
}

/** Whether a credential the server holds still reads this node: the token, its ACL, the user, its ACL and the role. */
function works(id: string, secret: string): boolean {
  const files = snapshot();
  return (
    files[`token.omz@pve!${id}`]?.trim() === secret &&
    `acl.tokens.omz@pve!${id}.${ROLE}` in files &&
    files["user.omz@pve"] !== undefined &&
    `acl.users.omz@pve.${ROLE}` in files &&
    files[`role.${ROLE}`]?.trim() === PRIVS
  );
}

/** A node enrolled by version 0.2.5: token id `omz`, whose secret the server holds. */
function enrolledBy025(secret: string): void {
  const files: Record<string, string> = {
    [`role.${ROLE}`]: `${PRIVS}\n`,
    "user.omz@pve": "enabled\n",
    [`acl.users.omz@pve.${ROLE}`]: "",
    "token.omz@pve!omz": `${secret}\n`,
    [`acl.tokens.omz@pve!omz.${ROLE}`]: "",
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(node.state, name), content);
}

const enrolled = (): Response =>
  Response.json({ host_id: "0190f0a0-0000-7000-8000-000000000001", name: "omzlab", cluster: "omzlab", nodes: ["pve-1", "pve-2"] }, { status: 201 });

const refused = (status: number, code: string, message: string): Answer => () =>
  Response.json({ error: { code, message, hint: "Make a new code." } }, { status });

const EXPIRED = refused(403, "code_expired", "The enroll code is used, unknown or expired");

/** The script for the fake server, pinned to its key. */
const pinned = (): string => rendered(ours(), spkiPin(serverCert.der));

/** The token id the last post-back sent, without the user. */
function sentToken(): string {
  return String(posts.at(-1)?.token_id ?? "").replace(/^omz@pve!/, "");
}

/** Whether the run removed, or took the ACL off, token `id`. */
const touched = (id: string): boolean =>
  calls().some((line) => line === `pveum user token remove omz@pve ${id}` || line.startsWith(`pveum acl delete / --tokens omz@pve!${id} `));

describe("enroll.sh against a stand-in node and server", () => {
  test("a server it cannot reach changes nothing on the node", async () => {
    const before = snapshot();
    const done = await enroll(rendered(`https://127.0.0.1:${await closedPort()}`, spkiPin(serverCert.der)));
    expect(done.status).not.toBe(0);
    expect(done.err).toContain("did not answer, so nothing changed on pve-1");
    expect(writes()).toEqual([]);
    expect(snapshot()).toEqual(before);
    expect(posts).toEqual([]);
  });

  test("a server whose key is not the pinned one changes nothing on the node", async () => {
    enrolledBy025("old-secret");
    const before = snapshot();
    const done = await enroll(rendered(ours(), spkiPin(otherCert.der)));
    expect(done.status).not.toBe(0);
    expect(done.err).toContain("does not trust the certificate of Omegastar Zero");
    expect(writes()).toEqual([]);
    expect(snapshot()).toEqual(before);
    expect(posts).toEqual([]);
  });

  test("without a pin, a server the system does not trust changes nothing on the node", async () => {
    const before = snapshot();
    const done = await enroll(rendered(ours(), null));
    expect(done.status).not.toBe(0);
    expect(done.err).toContain("does not trust the certificate of Omegastar Zero");
    expect(writes()).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  test("a first enroll makes the role, user, token and ACLs and sends every node's certificate", async () => {
    answer = enrolled;
    const done = await enroll(rendered(ours(), spkiPin(serverCert.der)));
    expect(done.err).toBe("");
    expect(done.status).toBe(0);
    expect(done.out).toBe("Added pve-1 (omzlab) to Omegastar Zero\nMonitoring nodes: pve-1, pve-2\n");
    expect(posts.length).toBe(1);
    const sent = posts[0] ?? {};
    const id = String(sent.token_id);
    expect(id).toMatch(/^omz@pve!omz-[0-9a-f]{8}$/);
    const tokenId = id.slice("omz@pve!".length);
    expect(Object.keys(tokens())).toEqual([tokenId]);
    expect(works(tokenId, String(sent.token_secret))).toBe(true);
    expect(sent).toEqual({
      code: "ABCDE-12345",
      url: "https://10.0.0.11:8006",
      token_id: id,
      token_secret: sent.token_secret,
      fingerprint: fingerprint(nodeCerts["pve-1"] ?? ""),
      node: "pve-1",
      cluster: "omzlab",
      nodes: [
        { name: "pve-1", fingerprint: fingerprint(nodeCerts["pve-1"] ?? "") },
        { name: "pve-2", fingerprint: fingerprint(nodeCerts["pve-2"] ?? "") },
      ],
    });
  });

  test("--remove takes away the user, every token it made, the ACLs and the role", async () => {
    answer = enrolled;
    expect((await enroll(rendered(ours(), spkiPin(serverCert.der)))).status).toBe(0);
    const done = await run(rendered(ours(), spkiPin(serverCert.der)), ["--remove"]);
    expect(done.status).toBe(0);
    expect(done.out).toBe("Removed the Omegastar Zero user, token and role from pve-1\n");
    expect(snapshot()).toEqual({});
  });

  test("a refused code removes everything the run made on a new node", async () => {
    answer = EXPIRED;
    const done = await enroll(pinned());
    expect(done.status).not.toBe(0);
    expect(done.out).toBe("");
    expect(done.err).toContain("error: The enroll code is used, unknown or expired\n");
    expect(done.err).toContain("pve-1 is back as it was before this run\n");
    expect(posts.length).toBe(1);
    expect(snapshot()).toEqual({});
  });

  test("a refused code on an enrolled node keeps the token the server holds", async () => {
    enrolledBy025("old-secret");
    const before = snapshot();
    answer = EXPIRED;
    const done = await enroll(pinned());
    expect(done.status).not.toBe(0);
    expect(touched("omz")).toBe(false);
    expect(works("omz", "old-secret")).toBe(true);
    expect(snapshot()).toEqual(before);
  });

  test("a re-run whose post-back fails leaves the earlier enrollment working", async () => {
    answer = enrolled;
    expect((await enroll(pinned())).status).toBe(0);
    const held = sentToken();
    const secret = String(posts.at(-1)?.token_secret);
    const before = snapshot();
    answer = refused(502, "host_unreachable", "Omegastar Zero could not reach https://10.0.0.11:8006");
    const done = await enroll(pinned());
    expect(done.status).not.toBe(0);
    expect(done.err).toContain("error: Omegastar Zero could not reach https://10.0.0.11:8006\n");
    expect(sentToken()).not.toBe(held);
    expect(touched(held)).toBe(false);
    expect(works(held, secret)).toBe(true);
    expect(snapshot()).toEqual(before);
  });

  test("a re-run the server takes swaps the token and removes the older ones it made", async () => {
    enrolledBy025("old-secret");
    writeFileSync(join(node.state, "token.omz@pve!omz-0badc0de"), "orphan\n");
    writeFileSync(join(node.state, "token.omz@pve!backup"), "not-ours\n");
    answer = enrolled;
    const done = await enroll(pinned());
    expect(done.status).toBe(0);
    expect(done.out).toBe("Added pve-1 (omzlab) to Omegastar Zero\nMonitoring nodes: pve-1, pve-2\n");
    const now = sentToken();
    expect(Object.keys(tokens()).toSorted()).toEqual(["backup", now].toSorted());
    expect(works(now, String(posts.at(-1)?.token_secret))).toBe(true);
    expect(`acl.tokens.omz@pve!omz.${ROLE}` in snapshot()).toBe(false);
  });

  test("a lost answer keeps the new token, which the server may hold, and the old one", async () => {
    enrolledBy025("old-secret");
    answer = () => new Response("<html>504 Gateway Time-out</html>", { status: 504, headers: { "content-type": "text/html" } });
    const done = await enroll(pinned());
    expect(done.status).not.toBe(0);
    expect(done.err).toContain("error: Omegastar Zero at https://127.0.0.1:");
    expect(done.err).toContain(`The new token omz@pve!${sentToken()} stays in case Omegastar Zero saved it`);
    expect(works("omz", "old-secret")).toBe(true);
    expect(works(sentToken(), String(posts.at(-1)?.token_secret))).toBe(true);
  });

  test("a pveum failure partway removes what the run made and keeps the earlier token", async () => {
    const fresh = await enroll(pinned(), "acl modify / --tokens");
    expect(fresh.status).not.toBe(0);
    expect(fresh.err).toContain("pve-1 is back as it was before this run\n");
    expect(snapshot()).toEqual({});
    enrolledBy025("old-secret");
    const before = snapshot();
    const again = await enroll(pinned(), "acl modify / --tokens");
    expect(again.status).not.toBe(0);
    expect(works("omz", "old-secret")).toBe(true);
    expect(snapshot()).toEqual(before);
    expect(posts).toEqual([]);
  });

  test("a download cut short runs nothing and fails", async () => {
    answer = enrolled;
    const whole = pinned();
    for (const cut of [whole.indexOf("pveum role add"), whole.indexOf("for old in $(tokens)", whole.indexOf("undo=\n"))]) {
      expect(cut).toBeGreaterThan(0);
      const done = await enroll(whole.slice(0, cut));
      expect(done.status).not.toBe(0);
      expect(calls()).toEqual([]);
    }
    expect(posts).toEqual([]);
  });

  test("--remove also takes away the token version 0.2.5 made", async () => {
    enrolledBy025("old-secret");
    const done = await run(rendered(`https://127.0.0.1:${await closedPort()}`, null), ["--remove"]);
    expect(done.status).toBe(0);
    expect(snapshot()).toEqual({});
  });
});
