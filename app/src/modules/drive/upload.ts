// Uploads: every file goes through an upload session (`drive.uploads_create`) and tus 1.0.0 PATCH chunks,
// with tus-js-client doing the chunking, the retries and the resume. A session the server still holds for the same
// name, size and folder is picked up again. An upload cut by a reload or a lost connection goes on where it stopped.
//
// On the web tus-js-client sends its own requests (byte-level progress, the real tus headers). The desktop and phone
// apps reach the server only through the app's transport, which has no response headers. There
// `TransportStack` answers tus from the session's JSON (`drive.uploads_get`) instead of the `Upload-Offset` header.
import { useSyncExternalStore } from "react";
import { type HttpRequest, type HttpResponse, type HttpStack, Upload } from "tus-js-client";

import { ApiError, activeTransport } from "../../api/client";
import { webTransport } from "../../api/transport";
import { driveApi, errorText, isCode, PERSONAL, uploadPath } from "./api";
import type { DriveItem, DriveUpload } from "./types";

const MIB = 1024 * 1024;
/** Chunk sizes: the server takes at most 8 MiB; the transport sends base64 through the app's bridge, so less there. */
const WEB_CHUNK = 8 * MIB;
const TRANSPORT_CHUNK = 4 * MIB;
/** Waits before each retry of a failed chunk, the tus-js-client way. */
const RETRY_DELAYS = [0, 1000, 3000, 5000, 10_000, 20_000];
/** Uploads running at the same time; the rest wait. */
const PARALLEL = 2;

export type UploadState = "waiting" | "uploading" | "done" | "failed" | "conflict" | "canceled";

export interface UploadTask {
  key: string;
  name: string;
  size: number;
  /** The folder it goes to: a drive id (or `personal`) and a folder id (null: the drive's root). */
  driveId: string;
  parentId: string | null;
  sent: number;
  state: UploadState;
  error: string | null;
  item: DriveItem | null;
  /** The server's upload session, once made. */
  uploadId: string | null;
  /** Store as a new version of the file with the same name. */
  replace: boolean;
}

interface Running {
  file: File;
  tus: Upload | null;
}

const decoder = new TextDecoder();

/** One tus answer: a status, the headers tus reads, and a body. */
class Answer implements HttpResponse {
  constructor(
    private readonly status: number,
    private readonly headers: Record<string, string>,
    private readonly body: string,
  ) {}
  getStatus(): number {
    return this.status;
  }
  getHeader(header: string): string | undefined {
    return this.headers[header.toLowerCase()];
  }
  getBody(): string {
    return this.body;
  }
  getUnderlyingObject(): unknown {
    return null;
  }
}

const isOk = (status: number) => status >= 200 && status < 300;

/** tus requests through the app's transport (see the top of this file). */
class TransportRequest implements HttpRequest {
  private readonly headers: Record<string, string> = {};
  private progress: (bytes: number) => void = () => undefined;
  private aborted = false;

  constructor(
    private readonly method: string,
    private readonly url: string,
  ) {}

  getMethod(): string {
    return this.method;
  }
  getURL(): string {
    return this.url;
  }
  setHeader(header: string, value: string): void {
    this.headers[header] = value;
  }
  getHeader(header: string): string | undefined {
    return Object.entries(this.headers).find(([name]) => name.toLowerCase() === header.toLowerCase())?.[1];
  }
  setProgressHandler(handler: (bytes: number) => void): void {
    this.progress = handler;
  }
  abort(): Promise<void> {
    this.aborted = true;
    return Promise.resolve();
  }
  getUnderlyingObject(): unknown {
    return null;
  }

  /** The session as the server has it now, answered the way a tus `HEAD` or `PATCH` would answer. */
  private async position(status: number): Promise<HttpResponse> {
    const response = await activeTransport().request("GET", this.url, { Accept: "application/json" });
    const text = decoder.decode(response.body);
    if (!isOk(response.status)) return new Answer(response.status, {}, text);
    const upload = JSON.parse(text) as DriveUpload;
    const headers: Record<string, string> = { "upload-offset": String(upload.offset), "upload-length": String(upload.size), "tus-resumable": "1.0.0" };
    if (upload.item) headers["x-drive-item-id"] = upload.item.id;
    return new Answer(status, headers, "");
  }

  async send(body?: unknown): Promise<HttpResponse> {
    if (this.method === "HEAD") return this.position(200);
    const bytes = body instanceof Blob ? new Uint8Array(await body.arrayBuffer()) : body instanceof Uint8Array ? body : undefined;
    if (this.aborted) throw new Error("upload aborted");
    const response = await activeTransport().request(this.method, this.url, this.headers, bytes);
    if (this.aborted) throw new Error("upload aborted");
    if (!isOk(response.status)) return new Answer(response.status, {}, decoder.decode(response.body));
    this.progress(bytes?.length ?? 0);
    return this.position(response.status);
  }
}

/** tus-js-client's `HttpStack` over the app's transport. */
export class TransportStack implements HttpStack {
  createRequest(method: string, url: string): HttpRequest {
    return new TransportRequest(method, url);
  }
  getName(): string {
    return "omz-transport";
  }
}

/** Reads a `File` or `Blob` in slices; the same in every environment tus-js-client runs in. */
const blobReader = {
  openFile(input: Blob) {
    return Promise.resolve({
      size: input.size,
      slice: (start: number, end: number) => Promise.resolve({ value: input.slice(start, end), done: end >= input.size }),
      close: () => undefined,
    });
  },
};

type Listener = () => void;

/** The uploads of this page: a small store React reads with `useUploads`. */
export class UploadQueue {
  private tasks: UploadTask[] = [];
  private readonly running = new Map<string, Running>();
  private readonly listeners = new Set<Listener>();
  private readonly finished = new Set<(task: UploadTask) => void>();
  private counter = 0;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = (): readonly UploadTask[] => this.tasks;

  /** Hears each upload that finished, to refresh the folder it went to. */
  onFinished(listener: (task: UploadTask) => void): () => void {
    this.finished.add(listener);
    return () => this.finished.delete(listener);
  }

  private set(key: string, patch: Partial<UploadTask>): void {
    this.tasks = this.tasks.map((task) => (task.key === key ? { ...task, ...patch } : task));
    for (const listener of this.listeners) listener();
  }

  private task(key: string): UploadTask | undefined {
    return this.tasks.find((task) => task.key === key);
  }

  /** Queues files for the folder `parentId` of `driveId`. */
  add(files: readonly File[], driveId: string, parentId: string | null): void {
    const added = files.map((file): UploadTask => {
      this.counter += 1;
      const key = `u${this.counter}`;
      this.running.set(key, { file, tus: null });
      return { key, name: file.name, size: file.size, driveId, parentId, sent: 0, state: "waiting", error: null, item: null, uploadId: null, replace: false };
    });
    this.tasks = [...this.tasks, ...added];
    for (const listener of this.listeners) listener();
    this.pump();
  }

  private pump(): void {
    const active = this.tasks.filter((task) => task.state === "uploading").length;
    const next = this.tasks.filter((task) => task.state === "waiting").slice(0, Math.max(0, PARALLEL - active));
    for (const task of next) void this.start(task.key);
  }

  /** Finds a session the server still holds for this file, or makes one. */
  private async session(task: UploadTask, file: File): Promise<DriveUpload> {
    if (!task.replace) {
      const open = await driveApi.uploads().then((page) => page.items, () => [] as DriveUpload[]);
      const same = open.find(
        (upload) =>
          !upload.done &&
          upload.name === task.name &&
          upload.size === file.size &&
          (task.driveId === PERSONAL || upload.drive_id === task.driveId) &&
          (task.parentId === null || upload.parent_id === task.parentId),
      );
      if (same) return same;
    }
    return driveApi.createUpload({
      drive_id: task.driveId,
      ...(task.parentId ? { parent_id: task.parentId } : {}),
      name: task.name,
      size: file.size,
      ...(task.replace ? { replace: true } : {}),
    });
  }

  private async start(key: string): Promise<void> {
    const task = this.task(key);
    const run = this.running.get(key);
    if (!task || !run) return;
    this.set(key, { state: "uploading", error: null });
    let session: DriveUpload;
    try {
      session = await this.session(task, run.file);
    } catch (error) {
      if (isCode(error, "already_exists")) this.set(key, { state: "conflict", error: null });
      else this.set(key, { state: "failed", error: errorText(error) });
      this.pump();
      return;
    }
    if (this.task(key)?.state !== "uploading") return;
    this.set(key, { uploadId: session.id, sent: session.offset });
    const web = activeTransport() === webTransport;
    const tus = new Upload(run.file, {
      uploadUrl: uploadPath(session.id),
      uploadSize: run.file.size,
      chunkSize: web ? WEB_CHUNK : TRANSPORT_CHUNK,
      retryDelays: RETRY_DELAYS,
      storeFingerprintForResuming: false,
      removeFingerprintOnSuccess: false,
      fingerprint: () => Promise.resolve(`omz-drive-${session.id}`),
      fileReader: blobReader,
      ...(web ? {} : { httpStack: new TransportStack() }),
      onProgress: (sent) => this.set(key, { sent }),
      onSuccess: () => void this.succeed(key, session.id),
      onError: (error) => {
        if (this.task(key)?.state === "canceled") return;
        this.set(key, { state: "failed", error: tusError(error) });
        this.pump();
      },
    });
    run.tus = tus;
    tus.start();
  }

  private async succeed(key: string, uploadId: string): Promise<void> {
    const item = await driveApi.upload(uploadId).then((upload) => upload.item, () => null);
    const task = this.task(key);
    if (!task) return;
    this.set(key, { state: "done", sent: task.size, item });
    this.running.delete(key);
    const done = this.task(key);
    if (done) for (const listener of this.finished) listener(done);
    this.pump();
  }

  /** Stops an upload and drops its session on the server. */
  async cancel(key: string): Promise<void> {
    const task = this.task(key);
    if (!task || task.state === "done") return;
    this.set(key, { state: "canceled" });
    const run = this.running.get(key);
    this.running.delete(key);
    await run?.tus?.abort().catch(() => undefined);
    if (task.uploadId) await driveApi.cancelUpload(task.uploadId).catch(() => undefined);
    this.pump();
  }

  /** Tries a failed upload again; the session keeps what already arrived. */
  retry(key: string): void {
    const task = this.task(key);
    if (!task || (task.state !== "failed" && task.state !== "conflict")) return;
    this.set(key, { state: "waiting", error: null });
    this.pump();
  }

  /** A name was taken: store the upload as a new version of that file. */
  replace(key: string): void {
    this.set(key, { replace: true });
    this.retry(key);
  }

  /** A name was taken: upload under `name` instead. */
  rename(key: string, name: string): void {
    this.set(key, { name, replace: false });
    this.retry(key);
  }

  /** Takes finished and canceled uploads off the list. */
  clear(): void {
    this.tasks = this.tasks.filter((task) => task.state !== "done" && task.state !== "canceled");
    for (const listener of this.listeners) listener();
  }

  /** Whether any upload still runs or waits, so the page can warn before it is closed. */
  busy(): boolean {
    return this.tasks.some((task) => task.state === "uploading" || task.state === "waiting");
  }
}

/** The server's words for a failed tus request, else tus-js-client's. */
function tusError(error: Error): string {
  const response = (error as { originalResponse?: HttpResponse | null }).originalResponse;
  const body = response?.getBody();
  if (body) {
    try {
      const parsed = JSON.parse(body) as { error?: { code?: string; message?: string; hint?: string } };
      if (parsed.error?.message) return errorText(new ApiError(response?.getStatus() ?? 0, parsed.error.code ?? "", parsed.error.message, parsed.error.hint ?? ""));
    } catch {
      // Not JSON: fall through to the client's words.
    }
  }
  return "The upload stopped. Check the connection and try again.";
}

/** The page's upload queue. */
export const uploads = new UploadQueue();

/** The uploads, following every change. */
export function useUploads(queue: UploadQueue = uploads): readonly UploadTask[] {
  return useSyncExternalStore(queue.subscribe, queue.snapshot, queue.snapshot);
}
