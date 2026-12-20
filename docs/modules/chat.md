# Chat

Chat is team messaging, backed by the bundled Zulip server: channels with topics, threads, direct messages, mentions, reactions, file uploads and search.

![A channel](../assets/screens/chat.png)

## How it works

Every person gets a chat account when they are added in [People](people.md); the first admin becomes the organization owner. The daemon keeps each person's Zulip API key and calls Zulip as that person, so the app and agents use chat with the same identity and rights. Zulip itself is never reachable from outside: the daemon proxies `/api/v1/chat/*` to Zulip's own API, and serves uploads and avatars under `/chat/user_uploads/*` and `/chat/user_avatars/*`. Profile photos from People become chat avatars.

Chat admins see **Archive** in a channel's header; it asks for the channel's name, typed. The **+** menu next to Channels has **Archived channels** for them, which lists every archived channel with **Unarchive**.

## For agents

The chat module adds a few plain operations for agents, next to the full proxy:

| Command | What it does |
|---------|--------------|
| `omzero chat info` | Your chat account. |
| `omzero chat channels` | Channels you can see. |
| `omzero chat messages --data '{"narrow": "[]", "anchor": "newest", "num": 20}'` | Messages that match a Zulip narrow. |
| `omzero chat send --data '{"to": {"type": "channel", "name": "general"}, "topic": "deploys", "content": "Done."}'` | Send a channel or direct message. |
| `omzero chat channels-archived` | Archived channels, with their ids (`chat:admin`). |
| `omzero chat channel-archive 7` | Archive a channel for everyone (`chat:admin`). Its messages are kept. |
| `omzero chat channel-unarchive 7` | Bring an archived channel back (`chat:admin`). |
| `omzero chat request --data '{"method": "GET", "path": "users/me", "body": {}}'` | Any call to Zulip's API as you. |

These commands print Zulip's own answer as `status` and `body`. For only the channel names, run `omzero chat channels --json | jq -r '.body.streams[].name'`.

The request bodies are described in `/api/openapi.json`; anything in [Zulip's REST API](https://zulip.com/api/) is reachable through `chat request` or `/api/v1/chat/<path>`.

## Permissions

| Permission | Allows |
|------------|--------|
| `chat:read` | Read channels, messages and your account. Read requests through the proxy. |
| `chat:write` | Send messages and make any other change through the proxy. |
| `chat:admin` | Archive and unarchive channels, and list archived ones. Admins have it. |

Members and guests get `chat:read` and `chat:write`.

## Search on an external database

Zulip ships its own stemming dictionaries for chat search, and they must sit on the database server. On a database without them, Zulip logs a warning that they are missing. Search still works, but it matches word forms less well. On a database server you manage, installing Zulip's dictionary files restores full search; [Zulip's PostgreSQL notes](https://zulip.readthedocs.io/en/latest/production/postgresql.html) cover remote databases. Hosted database services usually do not allow it.
