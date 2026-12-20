// The `omz-meet` service: Prosody, Jicofo, the video bridge, the web app and optionally a TURN server,
// in one pod that shares its loopback. Nothing in it needs keeping, so it has no volumes.

import { type IpAddr, Secret } from "../../core/index.ts";
import { Container, images } from "../../lib/runtime/index.ts";
import type { HostPort, Port, ServiceSpec, Target } from "../../lib/runtime/index.ts";
import type { SecretFields } from "./secrets.ts";
import { AUDIENCE, ISSUER } from "./token.ts";

export const SERVICE = "omz-meet";
/** The bridge's media port, UDP, on every host address. */
export const MEDIA_PORT = 10000;
/** TURN over TCP, on every host address, when TURN is on. */
export const TURN_PORT = 3478;
/** Where the web app listens in the pod. */
const WEB_PORT = 8000;
/** The bridge's REST port: health and statistics. */
const COLIBRI_PORT = 8080;
/** Jicofo's REST port: statistics. */
const JICOFO_PORT = 8888;
/** Names of the ports in the spec, which the runtime's endpoints carry. */
export const WEB = "http";
export const COLIBRI = "colibri";
export const JICOFO = "jicofo";
/** TURN relay ports. Relays stay inside the pod, so they are not published. */
const RELAY_PORTS: readonly [number, number] = [49160, 49200];

/** The bridge container, for logs. */
export const BRIDGE: Target = {
  service: SERVICE,
  container: "meet-jvb",
};

/** What the pod is made for. */
export interface Plan {
  /** The server's domain; the meetings are at `meet.<domain>`. */
  domain: string;
  /** Addresses the bridge tells browsers to send media to. */
  advertise: IpAddr[];
  turn: boolean;
}

/** `Plan::meet_host`: `meet.<domain>`. */
export function planMeetHost(plan: Plan): string {
  return `meet.${plan.domain}`;
}

/** Settings every Jitsi container reads. */
function sharedEnv(plan: Plan): Array<[string, string]> {
  const env: Array<[string, string]> = [
    ["TZ", "UTC"],
    ["PUBLIC_URL", `https://${planMeetHost(plan)}`],
    ["DISABLE_HTTPS", "1"],
    ["ENABLE_HTTP_REDIRECT", "0"],
    ["ENABLE_LETSENCRYPT", "0"],
    ["XMPP_SERVER", "127.0.0.1"],
    ["XMPP_BOSH_URL_BASE", "http://127.0.0.1:5280"],
    ["NGINX_RESOLVER", "127.0.0.1"],
    ["ENABLE_XMPP_WEBSOCKET", "1"],
    ["ENABLE_AUTH", "1"],
    ["AUTH_TYPE", "jwt"],
    ["JWT_APP_ID", ISSUER],
    ["JWT_ACCEPTED_ISSUERS", ISSUER],
    ["JWT_ACCEPTED_AUDIENCES", AUDIENCE],
    ["ENABLE_GUESTS", "1"],
    ["TOKEN_AUTH_URL", `https://${plan.domain}/api/v1/meet/auth?room={room}`],
    ["JVB_PORT", String(MEDIA_PORT)],
    ["JVB_ADVERTISE_IPS", plan.advertise.join(",")],
    ["JVB_DISABLE_STUN", "1"],
    ["COLIBRI_REST_ENABLED", "1"],
    ["JICOFO_ENABLE_REST", "1"],
    ["ENABLE_PREJOIN_PAGE", "0"],
    ["ENABLE_WELCOME_PAGE", "1"],
    ["ENABLE_RECORDING", "0"],
  ];
  if (plan.turn) {
    env.push(
      ["TURN_HOST", planMeetHost(plan)],
      ["TURN_PORT", String(TURN_PORT)],
      ["TURN_TRANSPORT", "tcp"],
    );
  }
  return env;
}

function jitsi(
  name: string,
  image: string,
  plan: Plan,
  secrets: Array<[string, Secret]>,
  memoryMib: number,
): Container {
  const made = new Container(`meet-${name}`, image);
  made.env = sharedEnv(plan);
  made.secretEnv = secrets;
  made.memoryMib = memoryMib;
  return made;
}

function secret(key: string, value: string): [string, Secret] {
  return [key, new Secret(value)];
}

function turn(secrets: SecretFields): Container {
  const made = new Container("meet-turn", images.COTURN);
  made.args = [
    "-n",
    `--listening-port=${TURN_PORT}`,
    "--use-auth-secret",
    "--static-auth-secret=$TURN_SECRET",
    "--realm=meet.jitsi",
    "--fingerprint",
    "--no-tls",
    "--no-dtls",
    "--no-cli",
    "--no-multicast-peers",
    `--min-port=${RELAY_PORTS[0]}`,
    `--max-port=${RELAY_PORTS[1]}`,
    "--pidfile=/tmp/turnserver.pid",
    "--log-file=stdout",
    "--simple-log",
  ];
  made.secretEnv = [secret("TURN_SECRET", secrets.turn)];
  const relay: HostPort = { port: TURN_PORT, protocol: "tcp" };
  made.hostPorts = [relay];
  made.memoryMib = 128;
  return made;
}

function port(name: string, number: number): Port {
  return { name, port: number };
}

/** The service for `plan`. */
export function spec(plan: Plan, secrets: SecretFields): ServiceSpec {
  const prosodySecrets = [
    secret("JWT_APP_SECRET", secrets.jwt),
    secret("JICOFO_AUTH_PASSWORD", secrets.jicofo),
    secret("JVB_AUTH_PASSWORD", secrets.jvb),
  ];
  if (plan.turn) {
    prosodySecrets.push(secret("TURN_CREDENTIALS", secrets.turn));
  }
  const prosody = jitsi("prosody", images.JITSI_PROSODY, plan, prosodySecrets, 256);
  const jicofo = jitsi(
    "jicofo",
    images.JITSI_JICOFO,
    plan,
    [secret("JICOFO_AUTH_PASSWORD", secrets.jicofo)],
    768,
  );
  const jvb = jitsi("jvb", images.JITSI_JVB, plan, [secret("JVB_AUTH_PASSWORD", secrets.jvb)], 1024);
  const media: HostPort = { port: MEDIA_PORT, protocol: "udp" };
  jvb.hostPorts = [media];
  jvb.readiness = { kind: "Http", port: COLIBRI_PORT, path: "/about/health" };
  const web = jitsi("web", images.JITSI_WEB, plan, [], 256);
  web.readiness = { kind: "Http", port: WEB_PORT, path: "/" };
  const containers = [prosody, jicofo, jvb, web];
  if (plan.turn) {
    containers.push(turn(secrets));
  }
  return {
    name: SERVICE,
    hostname: SERVICE,
    containers,
    ports: [port(WEB, WEB_PORT), port(COLIBRI, COLIBRI_PORT), port(JICOFO, JICOFO_PORT)],
    volumes: [],
    hostAliases: [],
  };
}

/**
 * The spec with placeholder values, for health, addresses and removal: those only use names.
 * It leaves out the optional TURN container, so health follows the four meeting containers.
 */
export function names(): ServiceSpec {
  const plan: Plan = {
    domain: "example.invalid",
    advertise: [],
    turn: false,
  };
  const secrets: SecretFields = {
    jwt: "",
    jicofo: "",
    jvb: "",
    turn: "",
  };
  return spec(plan, secrets);
}
