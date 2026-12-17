import { Channel, invoke, isTauri } from "@tauri-apps/api/core";

import { BlobUrlCache } from "./blobs";
import { fromBase64, type RawResponse, type Transport, toBase64 } from "./transport";

interface TauriResponse {
  status: number;
  content_type: string;
  body: string;
  version?: string | null;
}

type StreamMessage = { kind: "text"; text: string } | { kind: "end"; error: string | null };

export const inTauri = (): boolean => isTauri();

const request = async (
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: Uint8Array,
): Promise<RawResponse> => {
  const response = await invoke<TauriResponse>("omz_request", {
    request: { method, path, headers, body: body ? toBase64(body) : null },
  });
  return {
    status: response.status,
    contentType: response.content_type,
    body: fromBase64(response.body),
    version: response.version ?? undefined,
  };
};

/** The Rust side pins the profile's certificate fingerprint and adds the session bearer. */
export function tauriTransport(baseUrl: () => string): Transport {
  const blobs = new BlobUrlCache(64);
  const pending = new Map<string, Promise<string>>();
  const blobUrl = (path: string): Promise<string> => {
    const cached = blobs.get(path);
    if (cached) return Promise.resolve(cached);
    const inFlight = pending.get(path);
    if (inFlight) return inFlight;
    const load = request("GET", path, {})
      .then((response) => {
        if (response.status < 200 || response.status >= 300) throw new Error(`${path} answered ${response.status}`);
        const url = URL.createObjectURL(new Blob([response.body as BlobPart], { type: response.contentType }));
        blobs.set(path, url);
        return url;
      })
      .finally(() => pending.delete(path));
    pending.set(path, load);
    return load;
  };
  return {
    request,
    blobUrl,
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
