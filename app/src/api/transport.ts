import { sharedStreams } from "./sharedStream";

export interface RawResponse {
  status: number;
  contentType: string;
  body: Uint8Array;
  /** The server's version (`x-omz-version`), when it said. */
  version?: string;
}

/** How requests reach the server: same-origin `fetch` on the web, the pinned Rust client in Tauri. */
export interface Transport {
  request(
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: Uint8Array,
  ): Promise<RawResponse>;
  /** Streams the response body as text; `onEnd` runs once when the stream closes or fails. */
  stream(
    path: string,
    headers: Record<string, string>,
    onText: (text: string) => void,
    onEnd: (error?: unknown) => void,
  ): () => void;
  url(path: string): string;
  /** Present when `url()` alone cannot load a file (no cookies): fetches it and returns an object URL. */
  blobUrl?: (path: string) => Promise<string>;
}

/** One tab's own event stream over `fetch` (what every tab ran before streams were shared). */
export const fetchStream: Transport["stream"] = (path, headers, onText, onEnd) => {
  const abort = new AbortController();
  const run = async () => {
    const response = await fetch(path, {
      headers: { Accept: "text/event-stream", ...headers },
      credentials: "same-origin",
      signal: abort.signal,
    });
    if (!response.ok || !response.body) throw new Error(`stream answered ${response.status}`);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      onText(value);
    }
  };
  run().then(
    () => onEnd(),
    (error: unknown) => {
      if (!abort.signal.aborted) onEnd(error);
    },
  );
  return () => abort.abort();
};

export const webTransport: Transport = {
  async request(method, path, headers, body) {
    const response = await fetch(path, {
      method,
      headers,
      body: body as BodyInit | undefined,
      credentials: "same-origin",
    });
    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      body: new Uint8Array(await response.arrayBuffer()),
      version: response.headers.get("x-omz-version") ?? undefined,
    };
  },
  // Every tab of the origin shares one stream per path (./sharedStream.ts): six HTTP/1.1 connections per host last.
  stream: sharedStreams(fetchStream),
  url: (path) => path,
};

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
