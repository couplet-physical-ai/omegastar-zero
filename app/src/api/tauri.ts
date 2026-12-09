import { Channel, invoke, isTauri } from "@tauri-apps/api/core";

import { fromBase64, type Transport, toBase64 } from "./transport";

interface TauriResponse {
  status: number;
  content_type: string;
  body: string;
}

type StreamMessage = { kind: "text"; text: string } | { kind: "end"; error: string | null };

export const inTauri = (): boolean => isTauri();

/** The Rust side pins the profile's certificate fingerprint and adds the session bearer. */
export function tauriTransport(baseUrl: () => string): Transport {
  return {
    async request(method, path, headers, body) {
      const response = await invoke<TauriResponse>("omz_request", {
        request: { method, path, headers, body: body ? toBase64(body) : null },
      });
      return {
        status: response.status,
        contentType: response.content_type,
        body: fromBase64(response.body),
      };
    },
    stream(path, headers, onText, onEnd) {
      let closed = false;
      const channel = new Channel<StreamMessage>((message) => {
        if (closed) return;
        if (message.kind === "text") {
          onText(message.text);
        } else {
          closed = true;
          onEnd(message.error ?? undefined);
        }
      });
      const id = invoke<number>("omz_stream", { path, headers, channel });
      id.catch((error: unknown) => {
        if (!closed) {
          closed = true;
          onEnd(error);
        }
      });
      return () => {
        closed = true;
        id.then((streamId) => invoke("omz_stream_cancel", { id: streamId })).catch(() => undefined);
      };
    },
    url: (path) => `${baseUrl()}${path}`,
  };
}
