# Proxmox

Proxmox watches Proxmox VE clusters and standalone hosts: nodes, virtual machines, containers, storage, disks, ZFS pools, backups and the system journal. It shows them live, keeps their history and alerts the admins when something goes wrong.

Nothing is installed on the hosts. The server reads each host's own API with a read-only token, every few seconds. History comes from the round-robin database every Proxmox node already keeps, so the server stores no metrics of its own.

The module is off until an admin turns it on under **Settings → Modules**, or with `omzero api PATCH /api/modules/proxmox --data '{"enabled": true}'`.

## Adding a host

One command, run as root on any node of the cluster, adds the whole cluster. Make it on your computer:

```sh
omzero proxmox enroll-code
```

It prints a code that works once for 30 minutes and the command to paste on the node:

```sh
s=$(curl -fsSLk --pinnedpubkey 'sha256//DXPc5DBIbi9TVoDubNHfYKcbsFzV2rJPVmsL7lD6AoM=' https://10.0.0.5:7443/api/v1/proxmox/enroll.sh) && bash -c "$s" enroll.sh 0R3WH-GWAEN
```

Without a domain the command pins the server's certificate, so `curl` talks to this server and to nothing else. With a domain and a trusted certificate it is a plain `curl -fsSL`. When the nodes reach the server at another address than the one you use, name it: `omzero proxmox enroll-code --address 10.0.0.5`.

The script works on Proxmox VE 8 and 9. On the node it:

1. Checks that it reaches the server at the address and with the certificate the command names. When it does not, it stops and changes nothing on the node.
2. Makes the role `OMZMonitor` with `Sys.Audit`, `Sys.Syslog`, `VM.Audit`, `Datastore.Audit`, `Pool.Audit` and `SDN.Audit`, which read and change nothing.
3. Makes the user `omz@pve` and a new token such as `omz@pve!omz-3f9a0c1e` with privilege separation, and gives both the role on `/`.
4. Sends the token, the node's name, the cluster's name and the SHA-256 fingerprint of every node's certificate back with the code.

The server connects back before it saves anything, then pins the certificate it was sent, so the self-signed certificates Proxmox makes work as they are. Every node of the cluster comes in, and when the node you enrolled is down the server reads the cluster through another one. A standalone host is enrolled on its own and shows as a cluster of one.

Running the command again makes a new token. The old one keeps working until the server has taken the new one, and only then does the script delete it. When the server refuses the new token, for example because the code expired, the script deletes what it made and the host stays enrolled as it was. A host enrolled by version 0.2.5 has the token `omz@pve!omz`, which the next run deletes once the server has taken the new token. Read the script first with `omzero proxmox enroll-script`.

When the script fails it prints why and exits with a non-zero status. When `curl` cannot fetch the script at all, it prints why, nothing runs on the node, and the line exits with curl's non-zero status.

A host can also be added with a token you made yourself. Give the URL and the token. The fingerprint is optional: without it, a certificate the server does not trust is pinned as it is first seen.


```sh
omzero proxmox host-add --data '{"url": "https://10.0.0.21:8006", "token_id": "omz@pve!omz", "token_secret": "…", "fingerprint": "05:C6:34:…:50:50"}'
```

## Removing a host

```sh
omzero proxmox host-list
omzero proxmox host-remove 01a2802a-b1a8-739b-b575-e08c756f144b
```

The host's nodes and guests leave the page at once and its alerts close. The user, token and role stay on the Proxmox side. To delete them, run the enroll command there with `--remove` in place of the code: `s=$(curl … /api/v1/proxmox/enroll.sh) && bash -c "$s" enroll.sh --remove`.

## What you see

```sh
omzero proxmox overview                          # clusters, nodes, totals and open alerts
omzero proxmox node get omzlab/pve-1             # one node with its guests, storage, disks, ZFS pools and HA
omzero proxmox guest-list --type lxc --q web
omzero proxmox storage-list
omzero proxmox history --target node:omzlab/pve-1 --timeframe day --cf MAX
```

Ids are `<cluster>/<node>` for a node, `<cluster>/<vmid>` for a guest and `<cluster>/<node>/<storage>` for storage. The CLI and MCP encode them; in a raw request path, write the slash as `%2F`.

Each cluster is read every 5 seconds: nodes, guests and storage from `/cluster/resources`, and memory, swap, load, versions and kernel from each node's status. Guest network rates come from their counters. Node network rates, ZFS pools, HA and backups are read every minute. Disk SMART health and pending updates are read every 15 minutes. The page updates from the event stream as each poll lands.

Charts for the last hour, day, week, month or year come from the node's own round-robin database, averaged or the maximum per step. Nodes have CPU, memory, network, load and IO wait; guests have CPU, memory, network and disk IO; storage has used and total space. Answers are kept 30 seconds for an hour and up to 10 minutes for a year.

Tasks cover backups, migrations, starts and the rest, each with its output. The journal is a node's systemd journal, and without a node it is the cluster log:

```sh
omzero proxmox task-list --errors true --limit 20
omzero proxmox task-list --node omzlab/pve-2
omzero proxmox task-log omzlab/pve-2 'UPID:pve-2:00006681:0001DFE0:6B22D524:vzdump:202:root@pam:'
omzero proxmox journal --node omzlab/pve-1 --lines 100   # the node's systemd journal
omzero proxmox journal --lines 50                        # the cluster log of every cluster
```

## Alerts

| Alert | Severity | When |
|-------|----------|------|
| `host_unreachable` | critical | The server cannot read the host: it does not answer, refuses the token or shows another certificate. |
| `node_offline` | critical | The cluster says a node is offline. |
| `quorum_lost` | critical | The cluster lost quorum. |
| `cpu_high` | warning | A node's CPU is over its threshold for the sustain window. |
| `mem_high` | warning | A node's memory is over its threshold for the sustain window. |
| `storage_full` | warning | Storage is fuller than its threshold for the sustain window. |
| `disk_failing` | critical, or warning for wear | SMART health is not `PASSED` or `OK`, or the wear-out left is 10% or less. |
| `zfs_degraded` | critical | A ZFS pool is not `ONLINE`. |
| `backup_failed` | warning | The last backup of a guest failed. |

Offline nodes, lost quorum and hosts that cannot be read wait 30 seconds before they alert, so one missed poll does not page anyone. Disks, pools and backups alert at once. Each alert clears by itself when its condition is over. People who hold `admin` or `proxmox:admin` are notified once when an alert opens and once when it clears. Open alerts survive a restart of the server.

```sh
omzero proxmox alert-list
omzero proxmox settings-get
omzero proxmox settings-put --data '{"poll_s": 10, "thresholds": {"cpu": 0.9, "mem": 0.9, "storage": 0.85, "sustain_s": 300}, "notify": true}'
```

`poll_s` is 2 to 300 seconds. Thresholds are shares from above 0 up to 1, and `sustain_s` is at most a day.

## Checking a host

```sh
omzero proxmox host-test 01a2802a-b1a8-739b-b575-e08c756f144b
```

It connects with the stored token and pinned certificate and answers `ok` with the version and nodes it found, or the error:

- `host_unreachable`: the server cannot reach port 8006 of any node. Open it from the server to the nodes.
- `fingerprint_mismatch`: the host's certificate changed. Run the enroll command again to pin the new one.
- `token_invalid`: Proxmox refused the token, for example after `--remove`. Run the enroll command again.
- `pve_error`: Proxmox answered with an error; the message says which.

## Permissions

`proxmox:read` sees everything above. `proxmox:admin` also adds and removes hosts, makes enroll codes and changes the settings. Admins hold both. Token secrets are sealed with the server's key in the database and no route returns them.

## For agents

Every operation is an MCP tool and an `omzero proxmox` command. `GET /api/v1/proxmox/events` streams server-sent events to screens that stay open: a `snapshot` with the overview, then `node`, `guest`, `alert` and `alert_cleared` as they change. It does not end, so read it with a client that streams, such as `curl -N`, and have agents call `proxmox_overview` instead. `proxmox.enroll` is what the script calls with its code:

```sh
omzero proxmox enroll --data '{"code": "0R3WH-GWAEN", "url": "https://10.0.0.21:8006", "token_id": "omz@pve!omz", "token_secret": "…", "fingerprint": "05:C6:34:…:50:50", "node": "pve-1", "cluster": "omzlab", "nodes": []}'
```

[MCP](../agents/mcp.md#proxmox) lists every operation with its tool and command.
