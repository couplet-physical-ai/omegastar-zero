// A Jitsi signalling client over XMPP on WebSocket, for the live meeting test (Node 22 or later, no packages).
// usage: node xmpp-probe.mjs <ws-base> <room> <domain: meet.jitsi|guest.meet.jitsi> [jwt|-] [nick] [holdSeconds]
// Exit codes: 0 joined, 10 sign-in refused, 11 focus refused, 12 focus not ready, 13 room join refused,
// 2 to 4 connection trouble, 20 timeout.
const [base, room, domain, tokenArg = "-", nick = "probe" + Math.floor(Math.random() * 1e6), hold = "0"] = process.argv.slice(2);
const token = tokenArg === "-" ? null : tokenArg;
const url = `${base}/xmpp-websocket?room=${encodeURIComponent(room)}${token ? `&token=${token}` : ""}`;
const res = nick.replace(/[^A-Za-z0-9]/g, "").toLowerCase().slice(0, 8) || "probe";
const muc = `${room}@muc.meet.jitsi`;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), `[${nick}]`, ...a);
const ws = new WebSocket(url, "xmpp");
let step = "open", jid = "", done = false;
const send = (x) => ws.send(x);
let focusTries = 0;
const askFocus = () =>
  send(`<iq xmlns="jabber:client" type="set" to="focus.meet.jitsi" id="c1"><conference xmlns="http://jitsi.org/protocol/focus" room="${muc}" machine-uid="${nick}"><property name="startAudioMuted" value="9"/></conference></iq>`);
const open = () => send(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="${domain}" version="1.0"/>`);
const finish = (code, msg) => { if (done) return; done = true; log(msg); try { send(`<close xmlns="urn:ietf:params:xml:ns:xmpp-framing"/>`); ws.close(); } catch {} setTimeout(() => process.exit(code), 200); };
ws.addEventListener("open", () => { log("ws open", url.replace(/token=[^&]+/, "token=<jwt>")); open(); });
ws.addEventListener("error", (e) => finish(3, "ws error " + (e.message || "")));
ws.addEventListener("close", (e) => { if (!done) finish(4, `ws closed code=${e.code}`); });
ws.addEventListener("message", ({ data }) => {
  const x = String(data).replace(/'/g, '"');
  if (step === "open" && x.includes("<stream:features") || (step === "open" && x.includes("mechanisms"))) {
    if (!x.includes("ANONYMOUS")) return finish(2, "no ANONYMOUS mech: " + x.slice(0, 300));
    step = "auth"; send(`<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="ANONYMOUS"/>`); return;
  }
  if (step === "auth") {
    if (x.includes("<failure")) return finish(10, "SASL REFUSED: " + x.replace(/\s+/g, " ").slice(0, 300));
    if (x.includes("<success")) { log("SASL success"); step = "reopen"; open(); }
    return;
  }
  if (step === "reopen" && x.includes("bind")) { step = "bind"; send(`<iq xmlns="jabber:client" type="set" id="b1"><bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"/></iq>`); return; }
  if (step === "bind" && x.includes('id="b1"')) {
    jid = (x.match(/<jid>([^<]+)<\/jid>/) || [])[1]; log("bound", jid);
    step = "conf";
    askFocus();
    return;
  }
  if (step === "conf" && x.includes('id="c1"')) {
    const flat = x.replace(/\s+/g, " ");
    // Jicofo answers service-unavailable until its own XMPP session is up. Jitsi's web client asks again then,
    // after a growing pause, so the probe does the same; any other error is a refusal.
    if (x.includes('type="error"') && x.includes("service-unavailable") && focusTries < 8) {
      focusTries += 1;
      log(`focus not up yet (try ${focusTries}), asking again`);
      setTimeout(askFocus, 500 * 2 ** Math.min(focusTries, 4));
      return;
    }
    if (x.includes('type="error"')) return finish(11, "FOCUS REFUSED: " + flat.slice(0, 400));
    const ready = (x.match(/ready=['"](\w+)['"]/) || [])[1];
    log("focus reply ready=" + ready, flat.match(/<property name=['"]authentication['"][^>]*>/)?.[0] || "");
    if (ready !== "true") return finish(12, "FOCUS NOT READY (room not created/host absent): " + flat.slice(0, 400));
    step = "muc"; send(`<presence xmlns="jabber:client" to="${muc}/${res}"><x xmlns="http://jabber.org/protocol/muc"/><nick xmlns="http://jabber.org/protocol/nick">${nick}</nick></presence>`);
    return;
  }
  if (x.includes("<iq") && x.includes('type="get"') && x.includes("disco#info")) {
    const id = (x.match(/<iq[^>]*\sid="([^"]+)"/) || [])[1], from = (x.match(/<iq[^>]*\sfrom="([^"]+)"/) || [])[1];
    const f = ["urn:xmpp:jingle:1","urn:xmpp:jingle:apps:rtp:1","urn:xmpp:jingle:apps:rtp:audio","urn:xmpp:jingle:apps:rtp:video","urn:xmpp:jingle:transports:ice-udp:1","urn:xmpp:jingle:apps:dtls:0","urn:ietf:rfc:5761","urn:ietf:rfc:5888","urn:xmpp:jingle:apps:rtp:rtcp-fb:0","http://jitsi.org/json-encoded-sources","http://jitsi.org/source-name","http://jitsi.org/receive-multiple-video-streams","http://jitsi.org/ssrc-rewriting-1"];
    send(`<iq xmlns="jabber:client" type="result" id="${id}" to="${from}"><query xmlns="http://jabber.org/protocol/disco#info">${f.map(v => `<feature var="${v}"/>`).join("")}</query></iq>`);
    log("answered disco#info from", from); return;
  }
  if (x.includes("<iq") && x.includes('type="set"') && x.includes("urn:xmpp:jingle:1")) {
    const id = (x.match(/<iq[^>]*\sid=['"]([^'"]+)['"]/) || [])[1];
    const from = (x.match(/<iq[^>]*\sfrom=['"]([^'"]+)['"]/) || [])[1];
    const action = (x.match(/action=['"]([\w-]+)['"]/) || [])[1];
    send(`<iq xmlns="jabber:client" type="result" id="${id}" to="${from}"/>`);
    log(`jingle ${action} from ${from} (acked); candidates:`, [...x.matchAll(/<candidate [^>]*ip=['"]([^'"]+)['"][^>]*port=['"](\d+)['"][^>]*protocol=['"](\w+)['"]/g)].map(m => `${m[1]}:${m[2]}/${m[3]}`).join(","));
    return;
  }
  if (step === "muc" && x.includes("<presence") && x.includes(`${muc}/${res}`)) {
    if (x.includes('type="error"')) return finish(13, "MUC JOIN REFUSED: " + x.replace(/\s+/g, " ").slice(0, 400));
    if (x.includes('status code="110"') || x.includes("code='110'")) {
      const role = (x.match(/role=['"](\w+)['"]/) || [])[1], aff = (x.match(/affiliation=['"](\w+)['"]/) || [])[1];
      log(`JOINED ${muc} role=${role} affiliation=${aff}`); step = "in";
      setTimeout(() => finish(0, "leaving after hold"), Number(hold) * 1000);
    }
    return;
  }
  if (step === "in" && x.includes("<presence") && x.includes(muc)) {
    const who = (x.match(/from=['"][^/]+\/([^'"]+)['"]/) || [])[1];
    const role = (x.match(/role="(\w+)"/) || [])[1];
    if (who && who !== res) log("presence of", who, x.includes('type="unavailable"') ? "(left)" : "");
    else if (who === res && role) log("my role now", role, (x.match(/affiliation="(\w+)"/) || [])[1]);
  }
});
setTimeout(() => finish(20, "timeout at step " + step), (Number(hold) + 60) * 1000);
