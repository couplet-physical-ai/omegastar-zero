"""Writes sites/common_site_config.json and sites/apps.txt from the OMZ_ERP_* environment."""

import json
import os

BENCH = "/home/frappe/frappe-bench"
SITES = os.path.join(BENCH, "sites")
ORDER = ["frappe", "erpnext", "omz_bridge"]


def write(path, text):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.replace(tmp, path)


def redis(address, password):
    auth = f":{password}@" if password else ""
    return f"redis://{auth}{address}"


def main():
    env = os.environ
    os.makedirs(os.path.join(SITES, ".omz"), exist_ok=True)
    path = os.path.join(SITES, "common_site_config.json")
    try:
        with open(path, encoding="utf-8") as handle:
            conf = json.load(handle)
    except (FileNotFoundError, ValueError):
        conf = {}
    password = env.get("OMZ_ERP_REDIS_PASSWORD", "")
    queue = redis(env["OMZ_ERP_REDIS_QUEUE"], password)
    conf.update(
        {
            "db_host": env["OMZ_ERP_DB_HOST"],
            "db_port": int(env["OMZ_ERP_DB_PORT"]),
            "redis_cache": redis(env["OMZ_ERP_REDIS_CACHE"], password),
            "redis_queue": queue,
            "redis_socketio": queue,
            "socketio_uds": os.path.join(SITES, ".omz", "socketio.sock"),
            "webserver_port": int(env["OMZ_ERP_BACKEND_PORT"]),
            "default_site": env["OMZ_ERP_SITE"],
            "serve_default_site": True,
            "disable_website_cache": False,
        }
    )
    conf.pop("socketio_port", None)
    write(path, json.dumps(conf, indent=1, sort_keys=True))
    present = sorted(name for name in os.listdir(os.path.join(BENCH, "apps")) if not name.startswith("."))
    apps = [name for name in ORDER if name in present] + [name for name in present if name not in ORDER]
    write(os.path.join(SITES, "apps.txt"), "\n".join(apps) + "\n")


if __name__ == "__main__":
    main()
