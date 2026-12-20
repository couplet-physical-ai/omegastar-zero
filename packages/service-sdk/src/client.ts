// The module's own client for the server: it calls the API as the module, with `OMZ_MODULE_TOKEN`.

/** A failed call, with the server's `{"error": {code, message, hint}}`. */
export class OmzError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hint: string;

  constructor(status: number, code: string, message: string, hint = "") {
    super(message);
    this.name = "OmzError";
    this.status = status;
    this.code = code;
    this.hint = hint;
  }
}

export interface ClientOptions {
  /** Defaults to `OMZ_URL`, the server on the loopback. */
  url?: string;
  /** Defaults to `OMZ_MODULE_TOKEN`. */
  token?: string;
  fetch?: typeof fetch;
}

export interface Person {
  id: string;
  name: string;
  email: string;
  title?: string | null;
  department?: string | null;
  manager_id?: string | null;
  active?: boolean;
  [field: string]: unknown;
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export interface PeopleQuery {
  q?: string;
  team_id?: string;
  department_id?: string;
  manager_id?: string;
  active?: boolean;
  limit?: number;
  cursor?: string;
}

export interface Notification {
  /** Ids of the people to notify, at most 100. */
  to: string[];
  title: string;
  body?: string;
  subtitle?: string;
  /** The app path the notification opens, such as `/p/hello.greetings`. */
  url: string;
  /** The person who caused it. */
  actor?: string;
  thread?: string;
  data?: Record<string, unknown>;
}

export interface ChatMessage {
  to: { type: "channel"; name: string } | { type: "user"; user_id: number };
  topic?: string;
  content: string;
}

export interface ProxyCall {
  method: string;
  /** The path on the connection's service, such as `/v1/cards`. */
  path: string;
  query?: string;
  body?: string;
  content_type?: string;
}

export type Query = Record<string, string | number | boolean | null | undefined>;

const env = (name: string): string | undefined => (typeof process === "undefined" ? undefined : process.env[name]);

export function withQuery(path: string, query?: Query): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) params.append(key, String(value));
  }
  const text = params.toString();
  return text ? `${path}${path.includes("?") ? "&" : "?"}${text}` : path;
}

/** The module's client for the server: every call goes out with the module's own token, never a person's. */
export class OmzClient {
  readonly url: string;
  private readonly token: string;
  private readonly fetcher: typeof fetch;

  constructor(options: ClientOptions = {}) {
    const url = options.url ?? env("OMZ_URL");
    const token = options.token ?? env("OMZ_MODULE_TOKEN");
    if (!url || !token) throw new Error("the module client needs OMZ_URL and OMZ_MODULE_TOKEN (the server sets both)");
    this.url = url.replace(/\/+$/, "");
    this.token = token;
    this.fetcher = options.fetch ?? fetch;
  }

  /** One API call; JSON in and out. Throws {@link OmzError} on an error status. */
  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, accept: "application/json" };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await this.fetcher(`${this.url}${path}`, init);
    const text = await response.text();
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!response.ok) {
      const error = (data as { error?: { code?: string; message?: string; hint?: string } } | null)?.error;
      throw new OmzError(response.status, error?.code ?? "http_error", error?.message ?? `HTTP ${response.status}`, error?.hint ?? "");
    }
    return data as T;
  }

  readonly people = {
    get: (id: string): Promise<Person> => this.request("GET", `/api/v1/people/${encodeURIComponent(id)}`),
    list: (query: PeopleQuery = {}): Promise<Page<Person>> => this.request("GET", withQuery("/api/v1/people", { ...query })),
  };

  readonly notify = {
    /** Writes the notification to each person's inbox and pushes it to their phones. */
    send: (notification: Notification): Promise<{ items: Array<{ person_id: string; id: string }> }> =>
      this.request("POST", "/api/v1/notify/send", notification),
  };

  readonly chat = {
    /**
     * Posts as the module's own chat account. The server answers 200 with the chat server's own status and body.
     * A refusal from the chat server (status 400 or more) throws {@link OmzError}, so a failed post is never
     * taken for a sent one. Its message is the chat server's `msg`.
     */
    send: async (message: ChatMessage): Promise<{ status: number; body: unknown }> => {
      const answer = await this.request<{ status: number; body: unknown }>("POST", "/api/v1/chat-send", message);
      if (typeof answer?.status === "number" && answer.status >= 400) {
        const msg = (answer.body as { msg?: unknown } | null)?.msg;
        const text = typeof msg === "string" && msg !== "" ? msg : `the chat server answered ${answer.status}`;
        throw new OmzError(answer.status, "chat_refused", text, "Check the stream or person the message is sent to.");
      }
      return answer;
    },
  };

  readonly connections = {
    /** Asks the connection's approvers for access, as the module. */
    request: (slug: string, level: "read" | "write", reason: string): Promise<unknown> =>
      this.request("POST", "/api/v1/connections/requests", { connection_slug: slug, level, reason }),
    /** The server adds the connection's stored credential on the way out, so the module never holds it. */
    proxy: (slug: string, call: ProxyCall): Promise<unknown> =>
      this.request("POST", `/api/v1/connections/${encodeURIComponent(slug)}/proxy-call`, call),
  };
}

let shared: OmzClient | null = null;

/** The module's client from the environment, made on first use. */
export function omz(): OmzClient {
  shared ??= new OmzClient();
  return shared;
}
