# MCP frame goldens

These goldens record JSON-RPC frames sent to v0.2.5's `omzero mcp` stdio bridge and to `POST /mcp` on `omzero serve`. The HTTP transport uses streamable HTTP in stateless JSON mode. The files record what each frame got back. `--mcp` in the checker reads only the `initialize` and `tools/list` answers from `../mcp-tools.json`. These files pin JSON-RPC behavior: which frames get an answer, which error codes appear, which ids return, and what the bridge does with bad input.

## How they were recorded

- `../NORMALIZE.md` documents the server and binary setup. The binary was a debug build of `61a8e5f` and reported `omzero 0.2.5`. All built-in modules were on. The server ran as an admin, with the `parity-sample` config API and `hello` service module installed. This was the state in `../openapi.json` and `../mcp-tools.json`.
- stdio used `omzero mcp` in a scratch `HOME`. Its environment contained exactly `HOME`, `PATH=/usr/bin:/bin`, an empty `XDG_CONFIG_HOME`, and the scenario's `OMZ_URL`, `OMZ_API_KEY`, and `OMZ_FINGERPRINT`. The scenario's input file was sent through stdin, then stdin was closed.
- Each scenario ran twice. One run wrote the whole input at once. The paced run sent one line at a time, with 3 s without output after each line. This maps every reply line to the frame that caused it. The three runs gave the same reply lines in the same order, exit code, and stderr after normalization.
- HTTP used one request per frame. Each request had exactly the headers listed in the frame, plus the client's own `Content-Length`, `User-Agent`, `Accept-Encoding`, and `Host`. The body was sent as bytes. Every frame ran twice with the same answer after normalization.
- The whole recording ran twice in two sessions against the same server. `index.json` came out byte-identical.
- The two `--added-fields` scenarios came later, on 2026-12-20. A v0.2.5 release binary ran against a fresh server in the same state, after the requests of `../cli/fixtures.json`. They were recorded the same way, and a second full run gave the same replies after normalization. Their `sent` bodies and stdin name the page as `<fixture:page_id>`.

## Files

`index.json`, and for each stdio scenario `<id>.in`: the exact stdin bytes (a last line without newline, CR
characters and invalid UTF-8 kept).

```
{
  "format": 1,
  "source": "…",
  "tools_list": "../mcp-tools.json",
  "scenarios": [
    {"id": "stdio--script", "transport": "stdio", "about": "…", "needs": "server",
     "input": "stdio--script.in",
     "env": {"OMZ_URL": "<url>", "OMZ_API_KEY": "<api_key>", "OMZ_FINGERPRINT": "<fingerprint>"},
     "frames": [{"n": 1, "sent": "<line without its newline>", "replies": ["<reply line>", …]},
                {"n": 10, "sent_base64": "//4=", "replies": []},
                {"n": 39, "sent": "…", "eol": false, "replies": ["…"]}],
     "exit": 0, "stderr_empty": true, "stderr": ""},
    {"id": "http--script", "transport": "http", "about": "…", "needs": "server",
     "frames": [{"n": 1, "method": "POST", "headers": {"authorization": "Bearer <api_key>", …},
                 "sent": "<body>", "replies": ["<JSON-RPC message>"],
                 "http": {"status": 200, "content_type": "application/json", "body_kind": "json-rpc"}},
                {"n": 2, …, "replies": [], "http": {"status": 202, "content_type": null, "body_kind": "empty"}}]}
  ]
}
```

- stdio `frames` are input lines split on LF. Each frame has `sent`, or `sent_base64` when the line is not UTF-8. A last line without newline has `eol: false`.
- Each stdio frame lists the reply lines it caused, in order. An empty list `[]` means no reply. `exit` is the exit code once stdin is closed. `stderr_empty` says whether anything went to stderr. `stderr` is its normalized text.
- HTTP frames record `method`, `headers`, `sent` or `sent_base64`, and `replies`. Placeholders are filled in. An absent `sent` field means there is no body. Each array member of a batch answer is listed separately.
- The `http` data includes `status` and `content_type`. The content type is the lowercase media type without parameters, or `null` when there is no header.
- The `body_kind` values include `empty`, `json-rpc` for one message, and `json-rpc-batch` for an array of messages.
- Other `body_kind` values are `json` for other JSON such as the server's `{"error": {"code", "message", "hint"}}`, `sse`, and `text`.
- `body` is the normalized body for `json` and `text`. `session_id: true` means the answer carried `Mcp-Session-Id`. This never happens in v0.2.5.
- Scenarios marked `needs: "server"` need the server under test. Scenarios marked `none` run anywhere.
- `<fixture:NAME>` anywhere in a scenario is a value from `../cli/fixtures.json` (`../cli/README.md`, Fixtures).
- Placeholders in `env` and `headers`: `<url>` is the server's base URL. `<api_key>` is an admin's API key. `<fingerprint>` is its certificate's SHA-256 in lowercase hex. `<fingerprint_colons>` is the same value as `AB:CD:…`.
- A reply whose `result` is the string `"<tools/list>"` stands for `{"tools": [...]}` with the tools in `../mcp-tools.json` under `http.tools`. It uses the file's `served_order`. The recorded results equalled that exactly.

## Scenarios

| Id | Frames | What |
|----|-------:|------|
| `stdio--script` | 39 | The main script: initialize, the initialized notification, tools/list, tools/call that succeeds (`list_modules`, `whoami`, `api_request GET /api/modules`, also with `?limit=9007199254740993`) and that fails (unknown tool, `name: 42`, params `[1,2]`, no params, a missing argument, a 404 person, `api_request` without `method`, `POST /api/nope`), an unparseable line, blank lines, ping, a batch, an unknown method, an error and a result frame from the client, an object without `jsonrpc`, ids `"s13"`, `15.5`, `1.0`, `12345678901234567890`, `9007199254740993`, `0`, `null`, `""`, `-1`, `"jsonrpc": "1.0"`, another notification, `[]`, `42`, and a last line without newline |
| `stdio--script-pin-colons` | 39 | The same with `OMZ_FINGERPRINT` written `AB:CD:…` |
| `stdio--no-final-newline` | 2 | initialize, then a ping as a last line without newline |
| `stdio--crlf` | 4 | CRLF line ends and a line that is only CR |
| `stdio--tls-no-pin` | 3 | No `OMZ_FINGERPRINT`: the self-signed certificate is refused |
| `stdio--tls-wrong-pin` | 2 | `OMZ_FINGERPRINT` of 64 `a` |
| `stdio--no-key-401` | 2 | No `OMZ_API_KEY`: 401 |
| `stdio--bad-key-401` | 1 | `OMZ_API_KEY=omz_k_nobody`: 401 |
| `stdio--unreachable` | 2 | `OMZ_URL=http://127.0.0.1:1` (`needs: none`) |
| `stdio--bad-utf8` | 3 | initialize, a line of bytes `FF FE`, a ping |
| `stdio--empty` | 0 | Empty stdin (`needs: none`) |
| `http--script` | 39 | Every line of `stdio--script.in` (blank ones too) as its own `POST /mcp`, `MCP-Protocol-Version: 2025-06-18` from the second on |
| `http--bodies` | 3 | The bytes `FF FE LF`, a JSON body with a byte `FF` inside a string, a batch of one notification |
| `http--methods` | 4 | `GET`, `DELETE` and `PUT /mcp`, and `GET` without a credential |
| `http--headers` | 10 | No `MCP-Protocol-Version`, version `1999-01-01`, `Accept` with only one of the two types or `*/*`, `Content-Type: text/plain` or none, an `Mcp-Session-Id`, initialize asking for `2024-11-05` and for `1999-01-01` |
| `http--auth` | 4 | No `Authorization`, an unknown key, `Basic`, the scheme written `bearer` |
| `stdio--added-fields` | 5 | initialize, the initialized notification, then `keys_list`, `tasks_list` of project `PAR` and `docs_page_get` of the fixture page: the answers v0.3.0 extends with named properties |
| `http--added-fields` | 5 | Every line of `stdio--added-fields.in` as its own `POST /mcp`, `MCP-Protocol-Version: 2025-06-18` from the second on |

18 scenarios, 167 frames, 124 recorded replies.

What v0.2.5 does, as recorded:

- The bridge answers each line in order, one line per reply, with keys sorted. It skips blank lines, including CR-only lines. An unparseable line gets `-32700` and `id: null`. An error frame is echoed back to stdout with `id: null`, unchanged.
- Everything else goes to `/mcp`, one request per line. When `/mcp` fails because of no connection, TLS, or an HTTP error status, a request with an id gets `-32603`.
- The id is echoed as sent, including `15.5`, `12345678901234567890`, or `null`. Anything without an id or method gets nothing. This includes notifications, responses, batches, `[]`, `42`, and `{"foo":1}`.
- Non-UTF-8 stdin stops the bridge with exit code 1. The bridge writes `error: reading stdin: …` to stderr and gives no reply to the invalid line or later lines. Empty stdin exits 0 without output. Every other scenario exits 0 with empty stderr.
- `/mcp` answers requests with 200 and one JSON-RPC message of content type `application/json`. It answers notifications with 202 and no body.
- `/mcp` rejects invalid input with 400 and a JSON-RPC error. Rejected inputs include batches, `[]`, non-objects, client responses, and errors. The error for client responses and errors is `stateless server does not accept JSON-RPC responses`. It rejects ids that are not an integer or a string, including `15.5`, `null`, and values above 2^63. It rejects `jsonrpc` other than `2.0`, params that are not an object, and bodies that do not parse. Parse failures include `-32700`, empty and blank bodies, and invalid UTF-8.
- The id `1.0` is answered as `1`.
- `GET`, `DELETE`, and `PUT` answer 405 `Method Not Allowed` as text with no Content-Type. Without a valid credential, every method gets 401 with the server's JSON error body first.
- An unknown `MCP-Protocol-Version` is 400. An `Accept` header without both `application/json` and `text/event-stream` is 406. A Content-Type other than `application/json` is 415 with plain text bodies. `Mcp-Session-Id` is ignored. Initialize with an unknown version is answered with `2025-11-25`. The scheme `bearer` in lower case is not accepted.
- A tool call that the API refuses returns a result with `isError: true`. Its text is `<status> <code>: <message>` followed by `\nHint: <hint>`. The API's error body is `structuredContent`. Bad tool arguments are `isError: true` with text only. An unknown tool is `-32602`.

## Normalization

Apply these rules to every string in a reply, JSON or text body, or stderr. Apply them to the golden and the answer under test alike:

1. The API key used → `<api_key>`.
2. The server's base URL (`https://127.0.0.1:<port>`, no trailing slash) → `<url>`.
3. Its certificate fingerprint as lowercase hex, `AB:CD:…` and `ab:cd:…` → `<fingerprint>`.
4. In a scenario that uses fixtures, each value a fixture request captured → `<fixture:NAME>`, the longest value first.
5. UUIDs (8-4-4-4-12 hex) → `<uuid>`.
6. RFC 3339 timestamps → `<timestamp>`.
7. A whole string equal to `0.2.5` becomes `<version>`. The same applies to a `--actual-version` or the `serverInfo.version` reported by the server under test in an initialize answer. The reported version must look like a release.

Numbers are never converted. `lossless-json` keeps the text of every JSON number. Therefore `1.0`, `1`, `9007199254740993`, and `9007199254740992` all differ.

In the first recording, rule 2 matched the bridge's error messages, including `cannot reach <url>/mcp: …` and `<url>/mcp answered 401 …`. Rule 5 matched the admin's id in `whoami`. Rule 7 matched `serverInfo.version`. Rules 1, 3, 4 and 6 matched nothing. In the `--added-fields` scenarios, rule 4 matched the person, project, task and page ids, rule 5 the key and space ids, and rule 6 the timestamps. The unreachable address `http://127.0.0.1:1` is not a placeholder.

## How the checker compares

Run `bun tests/parity/check.ts --mcp-frames <url|command>`. See `--help` for details.

Replies are paired with golden replies by id. The checker uses the longest common subsequence of ids in order. It next matches the same id elsewhere and issues a warning. If an id names no request, such as an incorrectly echoed id, the checker pairs by position.

BEHAVIOUR differences include a missing or unexpected reply, the id's exact JSON text, and the result or error. The checker compares every member of the result. Object keys may be in any order. Numbers are compared as text.

A JSON document inside text content is compared as JSON. Formatting differences alone produce a warning.

Other BEHAVIOUR checks include the error code and every member besides `message` and `data`. They also cover stdio exit code, whether stderr is empty, and reply lines without a newline.

The checker also compares HTTP status, Content-Type media type, body kind, and `Mcp-Session-Id`. In a JSON error body, it compares every member except `message`, `hint`, and `detail`.

WORDING differences include `error.message`, `error.data` when it is only text, and text leaves of structured `data`. They include tool-error texts when `isError: true`, except the `<status> <code>:` prefix. Other WORDING fields are `message` and `hint` in `structuredContent.error`, stderr text, text bodies, and `message`/`hint`/`detail` in JSON error bodies.

## Named v0.3.0 additions

`index.json` stays the v0.2.5 record. The checker first appends the items of `accepted.json`, then reads the key `mcp_frames` of `../added-0.3.0.json`. Each element it names goes into the expected reply right after the element named in `after`. Then the reply is compared as above, index by index. Every v0.2.5 element must be there byte for byte and in order. A named element must be at its place with exactly its value. Anything else fails: an element nobody named, a named one elsewhere or changed, or a v0.2.5 element removed, renamed, moved or changed.

```
"mcp_frames": {
  "tools_list": {"from": "mcp_tools", "scenarios": ["http--script", …], "frames": [3], "reason": "…", "ref": "…"},
  "insert": [
    {"scenarios": ["http--script", "stdio--script", "stdio--script-pin-colons"],
     "frames": [{"n": 4, "tool": "list_modules"}, {"n": 19, "tool": "api_request", "path": "/api/modules"}, …],
     "array": "items", "key": "id",
     "items": [{"after": "sign", "value": {"enabled": true, "id": "drive", "kind": "built_in", "name": "Drive"}}, …],
     "reason": "…", "ref": "…"}
  ],
  "properties": [
    {"scenarios": ["http--added-fields", "stdio--added-fields"], "frames": [{"n": 3, "tool": "keys_list"}],
     "at": "/items/*", "values": {"cannot_reach": [], "current": true, "follows_owner": false},
     "reason": "…", "ref": "…"}
  ]
}
```

- `insert` entries extend the array `array` of a tool result, in its structured content and in the JSON of its text content. `key` names the member that identifies an object element. Without `key`, the array holds strings. Each frame must call `tool` and ask for `path`.
- `after` names the element the code puts right before the added one. It may be another added element.
- An `after` the reply lacks, or an added element the reply already has, is a broken entry, and loading fails. The same holds for a frame that calls another tool.
- `properties` entries add response properties with pinned values to a tool result, in its structured content and in the JSON of its text content. `at` is a JSON pointer to the objects that gain them: `*` stands for every element of an array, and `""` is the whole result. Each named property goes in at its place in key order, as the server writes sorted keys. Then the reply compares as above, so a changed value, a missing property or one nobody named fails. A property the v0.2.5 object already has, or a pointer that selects no object, is a broken entry. The values are compared after normalization, so the task's assignee is `<fixture:person_id>`.
- `tools_list` takes the tools/list additions from the key `from` of the same file (`mcp_tools`, written for the `--mcp` check). There, `tools` is a list of `{"name": …, "after": <the tool served right before it, or null for the first>}`; other members of that key are ignored. In the listed frames, the `<tools/list>` placeholder becomes the v0.2.5 tools with these inserted. A named tool is compared by name and position here, and `--mcp` compares its definition. Without the `from` key, the frames keep the v0.2.5 list.

The entries:

| Frames (`http--script`, `stdio--script`, `stdio--script-pin-colons`) | Named |
|---|---|
| 3 `tools/list` | The tools of key `mcp_tools`. |
| 4 `list_modules`, 19 and 26 `api_request GET /api/modules` | The rows `drive` after `sign`, `expenses` after `ui` and `crm` after `expenses`: 22 rows. |
| 32 `whoami` | `drive:read/write/admin` after `sign:admin`, `expenses:read/write/admin` after `ui:admin`, `crm:read/write/admin` after `expenses:admin`, `drive:share_public` after `crm:admin` (first of the permissions modules announce, before `erp:approve`): 73 permissions. |

| Frames (`http--added-fields`, `stdio--added-fields`) | Named properties |
|---|---|
| 3 `keys_list` | In each item: `cannot_reach: []`, `current: true`, `follows_owner: false`. |
| 4 `tasks_list` | In each item: `assignee_ids: ["<fixture:person_id>"]`. |
| 5 `docs_page_get` | In the page: `labels: []`. |
