// Dev-only y-websocket-protocol client for the harness (docs-app ships the real provider).
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as awarenessProtocol from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

export type Status = "connecting" | "connected" | "offline";

export class DevProvider {
  readonly awareness: awarenessProtocol.Awareness;
  synced = false;
  status: Status = "connecting";
  private ws: WebSocket | null = null;
  private listeners = new Set<() => void>();
  private stopped = false;
  private retry = 0;
  /** Every close (code, reason): the real-server run reads them (4403 = access revoked). */
  readonly closes: { code: number; reason: string; at: number }[] = [];
  /** Every open and first sync after it (the real-server run reads reconnect times). */
  readonly opens: { at: number; syncedAt?: number }[] = [];

  constructor(private url: string, readonly doc: Y.Doc) {
    this.awareness = new awarenessProtocol.Awareness(doc);
    doc.on("update", this.onDocUpdate);
    this.awareness.on("update", this.onAwareness);
    window.addEventListener("beforeunload", this.leave);
    this.connect();
  }

  on(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  private send(build: (e: encoding.Encoder) => void) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const e = encoding.createEncoder();
    build(e);
    this.ws.send(encoding.toUint8Array(e));
  }

  private connect() {
    if (this.stopped) return;
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.status = "connecting";
    this.emit();
    ws.addEventListener("open", () => {
      this.opens.push({ at: Date.now() });
      this.retry = 0;
      this.status = "connected";
      this.send((e) => {
        encoding.writeVarUint(e, MSG_SYNC);
        syncProtocol.writeSyncStep1(e, this.doc);
      });
      if (this.awareness.getLocalState()) {
        this.send((e) => {
          encoding.writeVarUint(e, MSG_AWARENESS);
          encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
        });
      }
      this.emit();
    });
    ws.addEventListener("message", (ev) => this.onMessage(new Uint8Array(ev.data as ArrayBuffer)));
    ws.addEventListener("close", (ev) => {
      this.closes.push({ code: ev.code, reason: ev.reason, at: Date.now() });
      this.status = "offline";
      this.emit();
      const others = [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID);
      awarenessProtocol.removeAwarenessStates(this.awareness, others, this);
      if (!this.stopped) setTimeout(() => this.connect(), Math.min(10_000, 500 * 2 ** this.retry++));
    });
  }

  private onMessage(data: Uint8Array) {
    const dec = decoding.createDecoder(data);
    const type = decoding.readVarUint(dec);
    if (type === MSG_SYNC) {
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MSG_SYNC);
      const kind = syncProtocol.readSyncMessage(dec, e, this.doc, this);
      if (encoding.length(e) > 1) this.ws?.send(encoding.toUint8Array(e));
      const last = this.opens[this.opens.length - 1];
      if (kind === syncProtocol.messageYjsSyncStep2 && last && !last.syncedAt) last.syncedAt = Date.now();
      if (kind === syncProtocol.messageYjsSyncStep2 && !this.synced) {
        this.synced = true;
        this.emit();
      }
    } else if (type === MSG_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), this);
    }
  }

  private onDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this) return;
    this.send((e) => {
      encoding.writeVarUint(e, MSG_SYNC);
      syncProtocol.writeUpdate(e, update);
    });
  };

  private onAwareness = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === this) return;
    const changed = added.concat(updated, removed);
    this.send((e) => {
      encoding.writeVarUint(e, MSG_AWARENESS);
      encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed));
    });
  };

  private leave = () => awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], "unload");

  destroy() {
    this.stopped = true;
    this.leave();
    window.removeEventListener("beforeunload", this.leave);
    this.doc.off("update", this.onDocUpdate);
    this.awareness.off("update", this.onAwareness);
    this.ws?.close();
  }
}
