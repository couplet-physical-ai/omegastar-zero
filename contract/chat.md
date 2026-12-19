# Chat

The typed `chat.*` operations next to the Zulip proxy (`/api/v1/chat/*` and `chat.request`). Server: `server/src/modules/chat`. App: `app/src/modules/chat`.

## Channels

| Operation | Route | Permission | Answer |
|-----------|-------|------------|--------|
| `chat.channels` | `GET /api/v1/chat-channels` | `chat:read` | `{"status": 200, "body": <Zulip GET /streams>}` |
| `chat.channels_archived` | `GET /api/v1/chat-channels/archived` | `chat:admin` | `[{"stream_id", "name", "description", "invite_only"}]`, by name |
| `chat.channel_archive` | `DELETE /api/v1/chat-channels/{id}` | `chat:admin` | `204` |
| `chat.channel_unarchive` | `POST /api/v1/chat-channels/{id}/unarchive` | `chat:admin` | `204` |

- `{id}` is the Zulip channel (stream) id.
- Archive and unarchive run as the chat owner account, so an admin can archive a channel they are not in. Archive is Zulip `DELETE /api/v1/streams/{id}`. Unarchive is `PATCH /api/v1/streams/{id}` with `is_archived=false` (Zulip 11.0, feature level 388).
- `chat.channels_archived` asks Zulip for `GET /api/v1/streams?include_all=true&exclude_archived=false` as the owner account (`exclude_archived` is Zulip 10.0, feature level 315). It keeps only the channels with `is_archived: true`, so private archived channels are listed too.
- Archiving keeps the channel's messages. Nobody can post in it, and it leaves everyone's channel list until it is unarchived.
- Each archive or unarchive writes an audit entry, `chat.channel_archive` or `chat.channel_unarchive`, with the target `chat/channel:<id>`.
- When Zulip refuses (an unknown id, or a channel already in that state), the answer is `502` with `error.code` `chat_upstream_rejected` and Zulip's message.
