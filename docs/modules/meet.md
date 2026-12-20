# Meetings

Meetings are video calls on the server's own Jitsi Meet. Signed-in people start rooms and join as themselves. People without an account join with the link while a room lets guests in.

![A call in the app](../assets/screens/meet.png)

## Turning meetings on

Calls run at `meet.<domain>`, so meetings need the server to have a domain. Without one, the Meetings page says **Set up a domain to turn on meetings**, and admins get a link to the domain settings.

Setting a domain turns meetings on in the same step. To leave them off, pass `--no-meetings` to `omzero server domain set`, or send `"meetings": false` with `server_domain_set`. Removing the domain turns meetings off. Rooms stay in the database either way.

Admins can also turn meetings on and off by hand:

```sh
omzero meet status
omzero meet enable
omzero meet enable --data '{"turn": true, "advertise_ips": ["203.0.113.7"]}'
omzero meet disable
```

`enable` without a body keeps the settings it had. `turn` adds a TURN relay on TCP port 3478, for people on networks that block UDP. `advertise_ips` are the addresses the video bridge gives browsers; by default it uses the server's own addresses.

## Network

Audio and video travel on UDP port 10000, straight to the server, so open it in any router or cloud firewall in front of it. On a home network, forward it on the router. With TURN on, open TCP port 3478 as well.

The web page and sign-in use port 443, like the rest of the server.

`omzero meet status` checks this and lists what to fix under `advice`. It names a port that `ufw` or `firewalld` keeps closed, with the command that opens it, and warns when another program holds UDP port 10000. The same advice shows up in `server domain check` while a domain is being set.

## How it works

The meetings service is one pod: Prosody for signaling, Jicofo to run the calls, the video bridge, and the Jitsi web front end. TURN adds a fifth container. It keeps no data of its own. Its passwords and its token secret are in the server's data directory under `meet/`.

The server applies the K3s objects in [`deploy/k3s/meet/omz-meet.yaml`](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/deploy/k3s/meet/omz-meet.yaml).

Jitsi only lets in people with a room token. The server makes one when a signed-in person joins: it names them, holds for one hour and works for one room. Whoever made the room joins as moderator, and so do admins. Everyone else joins as a member. Guests can only join a call that a signed-in person has started.

A room's link is `https://<domain>/meet/<room>`. The server answers it by who opens it:

- Someone signed in goes straight into the call with a token of their own.
- Someone else goes into the call as a guest when the room lets guests in. Otherwise they are asked to sign in first and then land on `/meetings?join=<room>`, which opens the call.
- A deleted room's link stops working.

The video call button in Chat uses the same server, so a call started from a chat message is a call on `meet.<domain>` too.

## Rooms

**Start meeting** makes a room and opens the call. Give it a time to schedule it instead; it then shows under **Coming up**. The list groups rooms as **Live now**, with how many people are in each call, **Coming up**, **Rooms** and **Recent**. **Copy invite link** copies the room's link. **Guests with the link** decides whether people without an account may join. Only whoever made a room, or an admin, can change or delete it.

A call goes on while you use other pages. A row at the bottom of the app shows **In a call** and the room's name, with **Back to call** and **Leave**. Joining another room ends the call you were in, and so does signing out. **Open in a new window** opens the call in a browser window of its own and ends it in the app.

## For agents

Every operation is an `omzero meet …` command and an MCP tool with the same name, dots turned into underscores:

| Command | MCP tool | What it does |
|---------|----------|--------------|
| `omzero meet rooms-list [--status live\|scheduled\|ended]` | `meet_rooms_list` | Rooms, newest first, with their link, status and how many people are in each call. |
| `omzero meet rooms-create --data '{"title": "Weekly review"}'` | `meet_rooms_create` | Makes a room. Optional: `slug`, `starts_at`, `ends_at`, `guests_allowed`, and `chat_channel` with `chat_topic` to post the link in Chat. |
| `omzero meet rooms-get <id>` | `meet_rooms_get` | One room. |
| `omzero meet rooms-update <id> --data '{"guests_allowed": false}'` | `meet_rooms_update` | Changes the title, the schedule or guest access. |
| `omzero meet rooms-delete <id>` | `meet_rooms_delete` | Deletes a room; its link stops working. |
| `omzero meet join <id or room name>` | `meet_join` | Your own link into the call, good for one hour. Open it yourself; do not share it. |
| `omzero meet invite <id> --data '{"emails": ["ada@example.com"]}'` | `meet_invite` | Notifies people with an account and returns the link to send everyone else. |
| `omzero meet status` | `meet_status` | Whether meetings are on, the service's health, calls now, and network advice. |
| `omzero meet enable` | `meet_enable` | Turns meetings on. Admins only. |
| `omzero meet disable` | `meet_disable` | Turns meetings off. Admins only. |

Room ids are UUIDs. A room's name, its `slug`, is the last part of its link. `meet.join` takes either, and also the room name of a Chat call.

```sh
omzero meet rooms-create --data '{"title": "Incident review", "chat_channel": "ops", "chat_topic": "incidents"}'
omzero --json meet rooms-list --status live | jq '.items[] | {title, participants}'
```

## Permissions

| Permission | Allows |
|------------|--------|
| `meet:read` | See rooms and the service status. |
| `meet:write` | Make rooms, join calls, invite people, and change or delete your own rooms. |
| `meet:admin` | Change or delete any room, and turn meetings on and off. |

Members get `meet:read` and `meet:write`. Guests get neither; they join calls through links.
