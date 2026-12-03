#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# != 2 ]]; then
    echo 'Usage: smoke-release.sh API_IMAGE FRONTEND_IMAGE' >&2
    exit 2
fi
platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$1")
frontend_platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$2")
if [[ "$platform" != "$frontend_platform" || ! "$platform" =~ ^linux/(amd64|arm64)$ ]]; then
    echo 'The smoke images must use the same supported Linux architecture.' >&2
    exit 2
fi
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
scratch=$(mktemp -d)
project="tucn_release_smoke_$(openssl rand -hex 8)"
fixture="$project-minio:fixture"

# Use only throwaway configuration, even when running from a configured checkout.
cat > "$scratch/compose.env" <<EOF
JWT_SECRET=$(openssl rand -hex 32)
CSRF_SECRET=$(openssl rand -hex 32)
NODE_ENV=production
COOKIE_SECURE=true
MINIO_ROOT_USER=release-smoke
MINIO_ROOT_PASSWORD=$(openssl rand -hex 24)
EOF
minio_password=$(sed -n 's/^MINIO_ROOT_PASSWORD=//p' "$scratch/compose.env")
cat >> "$scratch/compose.env" <<EOF
S3_ACCESS_KEY_ID=release-smoke
S3_SECRET_ACCESS_KEY=$minio_password
S3_BUCKET=tucn-release-smoke
PUBLIC_APP_URL=https://release-smoke.invalid
EOF

compose_command=(
    env -i PATH="$PATH" HOME="$HOME" DOCKER_CONFIG="${DOCKER_CONFIG:-$HOME/.docker}"
    RESEARCH_API_IMAGE="$1" RESEARCH_FRONTEND_IMAGE="$2" RESEARCH_SMOKE_MINIO_IMAGE="$fixture"
    RESEARCH_SMOKE_PLATFORM="$platform"
    docker compose --project-name "$project" --project-directory "$root"
    --env-file "$scratch/compose.env" -f "$root/docker-compose.yml"
    -f "$root/docker-compose.vm.yml" -f "$root/deployment/compose.smoke.yml"
)

compose() { "${compose_command[@]}" "$@"; }

cleanup() {
    local status=$?
    trap - EXIT
    if (( status != 0 )); then
        compose logs --no-color --tail 60 api frontend minio >&2 || true
    fi
    if ! compose down --volumes --remove-orphans --timeout 5; then
        status=1
    fi
    docker image rm "$fixture" >/dev/null 2>&1 || true
    rm -rf -- "$scratch"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

compose config --quiet
mkdir "$scratch/build"
docker build --platform "$platform" --file "$root/deployment/Dockerfile.minio-smoke" --tag "$fixture" "$scratch/build"
compose up --detach --no-build --no-deps --pull never minio
python3 -c 'import subprocess, sys; subprocess.run(sys.argv[1:], check=True, timeout=90)' \
    "${compose_command[@]}" run --rm --no-deps --pull never createbuckets
compose up --detach --no-build --no-deps --pull never api
compose up --detach --no-build --no-deps --pull never frontend

get() {
    compose exec -T frontend wget -T 4 -qO- "http://127.0.0.1$1" 2>/dev/null
}
probe() {
    get / | python3 -c 'import sys; assert "<html" in sys.stdin.read().lower()' 2>/dev/null &&
        get /api/health | python3 -c 'import json, sys; assert json.load(sys.stdin)["ok"] is True' 2>/dev/null &&
        get /api/opportunities | python3 -c 'import json, sys; assert isinstance(json.load(sys.stdin)["opportunities"], list)' 2>/dev/null
}
for attempt in {1..30}; do
    if probe; then break; fi
    if (( attempt == 30 )); then echo 'Frontend proxy smoke checks failed.' >&2; exit 1; fi
    sleep 2
done

compose exec -T api node - <<'JS'
const assert = require('node:assert/strict');
const storage = require('./services/storage');

async function probe() {
  assert.equal(process.env.SMTP_HOST, '');
  assert.equal(storage.provider, 's3');
  const key = 'release-smoke/probe.txt';
  const expected = 'S3 round trip through the API image';
  await storage.putObject({ key, body: Buffer.from(expected), contentType: 'text/plain' });
  try {
    const body = await storage.getObjectStream(key);
    const chunks = [];
    for await (const chunk of body) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), expected);
  } finally {
    await storage.deleteObject(key);
  }
}
probe().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
JS
echo 'Frontend, API, and MinIO smoke checks passed.'
