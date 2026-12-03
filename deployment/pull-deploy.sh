#!/usr/bin/env bash
set -euo pipefail
umask 077
exec python3 -B "$(dirname -- "${BASH_SOURCE[0]}")/pull_deploy.py" "$@"
