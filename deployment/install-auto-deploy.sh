#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
    echo 'Usage: sudo bash deployment/install-auto-deploy.sh EXISTING_PROJECT [APP_DIR]' >&2
    exit 2
}

[[ $# == 1 || $# == 2 ]] || usage
[[ $(id -u) == 0 ]] || { echo 'Run this installer as root on the VM.' >&2; exit 1; }
project=$1
[[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || usage
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
app_dir=$(cd -- "${2:-$source_dir}" && pwd -P)
config=/etc/utcn-research-deploy.env
lib=/usr/local/lib/utcn-research-deploy
unit=utcn-research-deploy

for dependency in docker oras python3 systemctl; do
    command -v "$dependency" >/dev/null || { echo "Missing command: $dependency" >&2; exit 1; }
done
docker --host unix:///var/run/docker.sock compose version
if systemctl is-active --quiet "$unit.timer" || systemctl is-active --quiet "$unit.service"; then
    echo "Stop $unit.timer and wait for $unit.service before reinstalling." >&2
    exit 1
fi

install -d -m 755 "$lib"
install -m 755 "$source_dir/deployment/pull-deploy.sh" "$lib/pull-deploy.sh"
install -m 644 "$source_dir/deployment/pull_deploy.py" "$source_dir/docker-compose.vm.yml" "$lib/"
install -m 644 "$source_dir/deployment/$unit.service" "$source_dir/deployment/$unit.timer" /etc/systemd/system/

python3 - "$config" "$app_dir" "$project" <<'PY'
import json
from pathlib import Path
import sys

file, app_dir, project = sys.argv[1:]
if any(ord(char) < 32 or ord(char) == 127 for char in app_dir):
    raise SystemExit("The Compose directory contains a control character.")
try:
    with Path(file).open("x", encoding="utf-8") as config:
        config.write("APP_DIR=" + json.dumps(app_dir, ensure_ascii=False) + "\n")
        config.write("COMPOSE_PROJECT_NAME=" + project + "\n")
except FileExistsError:
    print(f"Using existing {file}. Confirm the path and project match the running stack.")
PY

systemctl daemon-reload
echo 'Installed the deployment service and timer. Run the preflight and configure GHCR access before enabling the timer.'
