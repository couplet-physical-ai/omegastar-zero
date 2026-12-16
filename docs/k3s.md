# K3s

The server runs its bundled services, Keycloak, Vaultwarden and Zulip, on a [K3s](https://k3s.io) cluster, and setup always uses it. The daemon itself is a systemd service on a K3s node. It manages one namespace with the `k3s` executable.

## Requirements

- A machine running Ubuntu 24.04 on x86_64, for the daemon. One node is enough. The installer installs K3s when `k3s` is missing, with K3s's own script; a fresh K3s install has everything the server uses: `local-path` storage, CoreDNS and the flannel pod network.

  ```sh
  curl -sfL https://get.k3s.io | sh -
  ```

- No Traefik and no service load balancer. K3s's bundled Traefik takes ports 80 and 443 on the node, ahead of the server, so the domain and Let's Encrypt never reach it. The installer writes `/etc/rancher/k3s/config.yaml.d/50-omegastar-zero.yaml` with `disable: [traefik, servicelb]` before K3s starts. On a K3s that already ran, it writes the file and restarts K3s once; the running pods carry on.

- A PostgreSQL database (see [Install](install.md#requirements)) that the pods can reach at the host in its connection string. The pods see `127.0.0.1` as themselves, so a database on the node that listens only on the loopback does not work. One way out is to listen on an address the pods reach, such as the node's own address, and allow the pod network in `pg_hba.conf`:

  ```text
  # postgresql.conf
  listen_addresses = 'localhost,203.0.113.7'
  # pg_hba.conf
  host  omz  omz  10.42.0.0/16  scram-sha-256
  ```

  The other is a relay in front of it, such as `systemd-socket-proxyd` on the `cni0` bridge address, `10.42.0.1` on a single node. The pods and the daemon both reach that address. `tests/runtime/live.sh relay 10.42.0.1` sets one up.

- Memory and disk as in [Install](install.md#requirements). The two volume claims ask for 5 GiB (Vaultwarden) and 20 GiB (chat uploads); `local-path` puts them under `/var/lib/rancher/k3s/storage`.

## Install

Run the installer on the node:

```sh
sudo -i
npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz install
```

| Option | Default | Meaning |
|--------|---------|---------|
| `--k3s-config <path>` | `/etc/rancher/k3s/k3s.yaml` | The cluster's credentials file. |
| `--namespace <name>` | `omz` | The namespace of the services. The server creates it. |

The installer installs K3s when `k3s` does not run, writes the options given to `/etc/omegastar-zero/env` (`OMZ_K3S_CONFIG`, `OMZ_NAMESPACE`) and starts the daemon after `k3s.service`. Setup then goes on as in [Install](install.md#3-pair): pairing, the database, the domain, single sign-on and the first admin.

## What the server creates

Everything lives in the namespace and carries the label `omzero.io/managed-by=omzero`:

| Kind | Names | Notes |
|------|-------|-------|
| Deployment | `omz-keycloak`, `omz-vaultwarden`, `omz-chat` | One replica, strategy `Recreate`, service links off, readiness probes, memory limits. |
| Service | the same names | `ClusterIP`, or `NodePort` with `access = "node_port"`. |
| Secret | `omz-keycloak-env`, `omz-vaultwarden-env`, `omz-chat-env` | The services' passwords and keys, read by the pods as environment variables. They never appear on a command line. |
| PersistentVolumeClaim | `omz-vault-data` (5 GiB), `omz-zulip-data` (20 GiB) | `ReadWriteOnce`, on the default storage class (`local-path`) or `storage_class`. |

The `omz-chat` pod holds Zulip with its Redis, Memcached and RabbitMQ, with the hostname `omz-chat`. The server applies the objects with server-side apply under the field manager `omzero`, and stores a fingerprint of each service's settings and images in the annotation `omzero.io/spec`. A service is replaced only when its fingerprint changes.

On the node, images are pulled with K3s's bundled `crictl` before a service is replaced, so a failed pull leaves the running service alone. Where `crictl` cannot run, K3s pulls them when it starts the pods.

## Meetings

With a domain, [Meetings](modules/meet.md) add the Deployment, Service and Secret `omz-meet`; [`deploy/k3s/meet/omz-meet.yaml`](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/deploy/k3s/meet/omz-meet.yaml) shows them. It keeps no data. Media cannot pass through a proxy, so the video bridge takes UDP port 10000 on the node through a `hostPort`. With TURN on, the relay takes TCP port 3478 as well. Open both in the node's firewall and in any cloud firewall in front of it.

## ERP

Once installed, the [ERP](modules/erp.md) adds the Deployment, Service and Secret `omz-erp`. MariaDB, Redis and the ERPNext processes are containers of its one pod. The Deployment has one replica and strategy `Recreate`, so only one MariaDB ever writes its volume.

| Volume claim | Size | Holds |
| --- | --- | --- |
| `omz-erp-db` | 20 GiB | MariaDB |
| `omz-erp-sites` | 20 GiB | The site's settings and files |
| `omz-erp-redis` | 1 GiB | The job queue |
| `omz-erp-logs` | 1 GiB | Logs |

## How the daemon reaches the services

After the database step, the daemon reads the Services and writes where they answer into `/etc/omegastar-zero/server.toml`: `[keycloak] url`, `[vault] url`, `[zulip] url` and `[runtime] keycloak_health_url`. Setup, the health checks and the proxies use those URLs. Delete one and restart the daemon to look it up again, for example after you deleted the namespace.

- With `access = "cluster_ip"`, the default, the daemon dials the Services' cluster IPs. K3s routes them on every node, so this suits a daemon on a node.
- With `access = "node_port"`, for a daemon off the cluster, it dials node ports on `node_address`. Node ports listen on every address of every node, and the services speak plain HTTP. Restrict them: start K3s with `--kube-proxy-arg=nodeport-addresses=<the daemon's network>`, or let only the daemon's address through a firewall.

## How the services reach the daemon

Zulip sends push notifications through the daemon's push bouncer. The chat pod resolves `host.containers.internal` to the daemon's address, and the bouncer listens on that address on port 7445. Zulip trusts `X-Forwarded-For` only from `127.0.0.1`, the pod network and the daemon's address (`LOADBALANCER_IPS`).

The daemon's address is the node's first IPv4 address that is not on the loopback or a container bridge, such as `cni0` or `flannel.1`. The daemon saves it as `[runtime] daemon_address`; set it yourself when the node has several.

## Service modules

A [service module](build/service.md) with an image runs in the namespace too. A module with a binary still runs as a systemd unit on the node.

| Kind | Name | Notes |
|------|------|-------|
| Deployment | `omz-svc-<id>` | One container named `module`, ready when its health path answers on `PORT`. An `_` in the id becomes `-`. |
| Service | `omz-svc-<id>` | The port `http`, as `ClusterIP` or `NodePort` like the bundled services. |
| Secret | `omz-svc-<id>-env` | Every variable the module gets, its token and database password among them. |

The server proxies to the Service's address and posts events there. The pod listens on `0.0.0.0` and reaches the server at `http://host.containers.internal:7480`. That name resolves to `daemon_address`. The server serves port 7480 (`[services] internal_port`) on that address as well as on the loopback, in plain HTTP. Let only the pod network reach it, for example with a firewall rule.

The module's `DATABASE_URL` uses the host of the server's own connection string, so the pods must reach the database there (see [Requirements](#requirements)).

The server reads `/omz-module.json` from an image with `k3s ctr`: it pulls the image on the node, mounts it read-only and unmounts it. An image built on the node goes into K3s with `k3s ctr --namespace k8s.io images import <file>`.

Switching a module off scales its Deployment to zero. Switching it on applies the Deployment again with fresh variables. Removing it deletes the Deployment, the Service and the Secret.

## Settings

The `[runtime]` table of `server.toml`:

| Key | Default | Meaning |
|-----|---------|---------|
| `k3s_config` | `"/etc/rancher/k3s/k3s.yaml"` | The cluster's credentials file. Also `OMZ_K3S_CONFIG`. |
| `namespace` | `"omz"` | Also `OMZ_NAMESPACE`. |
| `access` | `"cluster_ip"` | `"cluster_ip"` or `"node_port"`. |
| `node_address` | `127.0.0.1` | With `node_port`: the node the daemon dials. |
| `daemon_address` | looked up once | The daemon's address as the pods see it. |
| `pod_network` | `"10.42.0.0/16"` | The pod network, K3s's default. |
| `storage_class` | the cluster's default | The storage class of the volume claims. |
| `k3s` | `k3s` on the `PATH` | The `k3s` executable. |
| `keycloak_health_url` | looked up once | Keycloak's readiness URL, on its management port 9180. |

The `[services]` table sets `internal_port`, the daemon's plain HTTP port for modules and engines (7480); see [Architecture](architecture.md).

The `[bouncer]` table sets `listen` (the address the bouncer serves on) and `url` (the bouncer's URL as Zulip reaches it) when the defaults do not fit.

## Run it

The [CLI](agents/cli.md#the-bundled-services) manages the services:

```sh
omzero server runtime show        # kind, namespace, health, images, last rollout
omzero server runtime logs zulip --container zulip-rabbitmq
omzero server runtime restart vaultwarden
```

You can also look with K3s's own tools:

```sh
sudo k3s kubectl -n omz get deployments,pods,services,pvc
sudo k3s kubectl -n omz logs deployment/omz-chat -c zulip --tail=50
```

| When | What happens |
|------|--------------|
| A pod fails | K3s restarts it. |
| `k3s.service` restarts | The pods keep running. The daemon tries its start-up checks again for five minutes while the cluster comes back. |
| A new release starts | It pulls the new pinned images and replaces the services whose images or settings changed. It waits until every service is healthy; the others keep running. The data stays in the database and the volume claims. |
| Backups | Save the database, `/etc/omegastar-zero`, `/var/lib/omegastar-zero` and the two volume claims. With `local-path` they are the directories `/var/lib/rancher/k3s/storage/pvc-…_<namespace>_omz-vault-data` and `…_omz-zulip-data`. |
| Removal | `sudo k3s kubectl delete namespace omz` removes the services and, with them, the volume claims and their data. |

The objects the server applies are in [`deploy/k3s/omzero.yaml`](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/deploy/k3s/omzero.yaml), with placeholders for the passwords, so you can review them. You do not apply them yourself: the server does, with the passwords it made during setup.
