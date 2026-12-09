#!/bin/sh
# Container start (Dockerfile CMD). Fly mounts the volume at $DATA_DIR owned by root, so root makes
# it writable for the `node` user once, then the server runs as `node`, never as root.
# exec: the server becomes the container's main process and gets Fly's stop signal directly.
set -eu
# Without the volume, /data would be a folder on the machine's own disk, wiped on every restart:
# today's spending (the daily caps) and the pictures would be forgotten. Refuse to start instead.
if ! mountpoint -q "$DATA_DIR"; then
  echo "docker-start: no volume mounted at $DATA_DIR (see fly.toml [[mounts]])" >&2
  exit 1
fi
chown -R node:node "$DATA_DIR"
exec setpriv --reuid=node --regid=node --init-groups node --import tsx src/index.ts
