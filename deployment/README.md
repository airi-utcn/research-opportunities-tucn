# Automatic deployment to the UTCN VM

GitHub Actions tests the backend, frontend and deployment code, then builds and
smoke-tests the API and frontend on GitHub-hosted amd64 and arm64 runners. A
push to `main` is eligible only when GitHub associates its exact commit with a
PR merged into this repository's `main`. Direct pushes and manually dispatched
runs cannot publish. The publisher checks the current `main` HEAD before
publishing and again immediately before moving the production pointer.

The university VM checks GHCR over outbound HTTPS about every two minutes. It
runs the existing Compose project and uses the existing SQLite and MinIO
volumes. The pipeline requires no inbound deployment connection, VPN credentials,
webhook, or runner on the VM. [Timetable deployment reference](https://github.com/airi-utcn/Timetable-UTCN/blob/main/deployment/README.md)

## Release format

| GHCR package | Contents |
| --- | --- |
| `ghcr.io/airi-utcn/research-opportunities-tucn-api` | Tested API images |
| `ghcr.io/airi-utcn/research-opportunities-tucn-frontend` | Tested Nginx/frontend images |
| `ghcr.io/airi-utcn/research-opportunities-tucn-release` | One OCI artifact holding a release document |

The publisher writes SHA-specific tags in the form
`sha-<commit>-<run-id>-<attempt>`. The architecture-specific images carry the
same tag with an added `-amd64` or `-arm64` suffix. Retries get new tags. The two
multi-platform image digests and the full commit SHA are recorded in
`release.json`. Updating the single release package's `:production` tag
promotes the pair atomically. The VM pulls both images by digest and checks
their embedded commit revisions. Keep the published release tags and the
image indexes and platform manifests referenced by retained releases.

## GitHub setup

1. Open **Settings → Rules → Rulesets → New branch ruleset**. Target `main`
   and set enforcement to **Active**. Require a pull request before merging,
   block force pushes and branch deletion, and keep the bypass list empty
   for normal development. Add these required status checks once GitHub
   has recorded a run of each check:
   - `Backend tests`
   - `Frontend checks`
   - `Deployment checks`
   - `Image integration smoke (amd64)`
   - `Image integration smoke (arm64)`

   Select GitHub Actions as the expected source when available. Require a
   merge queue or require the branch to be up to date before merging. The
   workflow handles merge queue checks through `merge_group`. The two
   publication jobs only apply after a merge, so leave them off the
   required PR check list. [GitHub branch rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
2. Open **Settings → Actions → General**. Allow the pinned actions used by the
   workflow and confirm the organization permits both hosted Ubuntu runner
   architectures and GHCR package creation. The publisher receives a
   repository `GITHUB_TOKEN` with `packages: write`. The test jobs have
   read-only access. Keep GitHub Actions access to PR writes disabled for
   this pipeline. [GHCR publishing permissions](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)
3. Open **Settings → Environments → New environment** and create
   `production`. In **Deployment branches and tags**, select **Selected
   branches and tags** and allow the `main` branch. Leave required
   reviewers and wait timers unset for automatic publishing. No repository
   or environment secrets are required by the workflow.
4. If any of the three GHCR packages already exists, grant this repository
   **Write** under the package's **Package settings → Manage Actions
   access**. After the first eligible publish, verify all three packages
   exist. Give the VM's reader account access to all three private packages,
   or set all three packages to public if university policy permits.
5. Verify the first eligible release under **Actions → CI and publish**.
   The production job publishes to GHCR. Verify rollout from the VM
   journal separately.

## First-time VM setup

Use a systemd Linux VM with rootful Docker Engine on
`/var/run/docker.sock`, Docker Compose v2.24.4 or newer, Python 3.10 or newer,
and ORAS 1.4.0 installed on root's command path. Install ORAS from the official
release after checking the checksum for the VM architecture. Allow outbound TCP
443 to `ghcr.io` and its redirected package layer hosts, including
`pkg-containers.githubusercontent.com`. Keep the VM's existing TLS termination
and firewall configuration. [ORAS installation](https://oras.land/docs/installation/) [GitHub package endpoints](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#communication-requirements-for-github-hosted-runners)

1. Identify the **existing** stack and verify the corresponding frontend
   and MinIO containers have the same Compose project label:

   ```bash
   sudo docker ps -a \
     --filter label=com.docker.compose.service=api \
     --format '{{.Names}}  {{.Label "com.docker.compose.project"}}  {{.Label "com.docker.compose.project.working_dir"}}  {{.Label "com.docker.compose.project.config_files"}}'
   ```

   Use that project name, the original project directory, and the original
   Compose files in their original order. Check that the existing API uses
   `NODE_ENV=production`, `COOKIE_SECURE=true`, an HTTPS `PUBLIC_APP_URL`,
   and MinIO via `STORAGE_PROVIDER=s3`. Preserve the existing `.env`,
   secrets, bind mounts, port bindings, and proxy settings. Keep the Compose
   files and bind-mounted configuration writable only by trusted VM
   administrators. Store secrets and backups with restricted access. The
   installer targets an existing stack with an initialized SQLite database
   and running MinIO. Bring a fresh stack up separately using the university's
   approved base images and credentials before installing the updater.
2. Obtain the reviewed deployment files on the VM using your existing
   administrative access. From that checkout, set these variables to the
   values discovered in step 1 and run the installer:

   ```bash
   read -r -p 'Existing Compose project name: ' project
   read -r -p 'Existing Compose project directory: ' app_dir
   sudo bash deployment/install-auto-deploy.sh "$project" "$app_dir"
   sudoedit /etc/utcn-research-deploy.env
   ```

   The installer writes `APP_DIR` and `COMPOSE_PROJECT_NAME`. An existing
   updater config is kept on reinstall. If the stack was launched with
   multiple Compose files or a different environment file, add the following
   settings with your actual paths. The service appends the VM image overlay
   itself. Use colon-separated Compose file paths, relative to `APP_DIR` or
   absolute.

   ```ini
   DEPLOY_COMPOSE_FILES=docker-compose.yml:docker-compose.production.yml
   DEPLOY_ENV_FILE=/absolute/path/to/production.env
   ```

   Optional updater values are `MIN_FREE_MB=5120`,
   `DEPLOY_WAIT_SECONDS=90`, `FAILED_COOLDOWN_SECONDS=1800`, and
   `SQLITE_BACKUP_KEEP=7`. Keep sufficient capacity for both incoming
   images, rollback images, and SQLite snapshots.
3. For private packages, authenticate as the service user, root. Use a
   dedicated GitHub account or organization-approved service identity with
   read access to all three packages. Use a classic token scoped to
   `read:packages` and authorize organization SSO if required. Enter the
   token at Docker's password prompt. Store credentials in root's Docker
   credential store or protect its Docker configuration directory and file.

   ```bash
   sudo -H docker login ghcr.io
   sudo -H oras manifest fetch --descriptor \
     ghcr.io/airi-utcn/research-opportunities-tucn-release:production
   ```

   With public packages, the ORAS check works anonymously. The updater
   shares root's Docker registry configuration with ORAS.
4. Validate the existing project without contacting GHCR or recreating a
   container. Confirm the result and configure the independent backups
   described below before enabling the timer.

   ```bash
   sudo systemd-run --wait --collect \
     --property=EnvironmentFile=/etc/utcn-research-deploy.env \
     --property=StateDirectory=utcn-research-deploy \
     --property=StateDirectoryMode=0700 \
     /usr/local/lib/utcn-research-deploy/pull-deploy.sh --check
   ```

   The check logs to the transient unit's journal. The installer leaves the
   timer disabled.

## Verify the first rollout

With an eligible release in GHCR, run a manual check and inspect the journal
before enabling automatic checks. `systemctl start` here can apply that release.

```bash
sudo systemctl start utcn-research-deploy.service
sudo journalctl -u utcn-research-deploy.service -n 100 --no-pager
sudo cat /var/lib/utcn-research-deploy/state.json

sudo docker ps --filter "label=com.docker.compose.project=$project" \
  --format '{{.Names}}  {{.Image}}  {{.Status}}'
read -r -p 'Public HTTPS origin (without trailing slash): ' origin
curl -fsS "$origin/" -o /dev/null
curl -fsS "$origin/api/health"
curl -fsS "$origin/api/opportunities" | jq -e '.opportunities | type == "array"'

sudo systemctl enable --now utcn-research-deploy.timer
systemctl list-timers utcn-research-deploy.timer
```

Compare the `current.release.commit` recorded on the VM with the merged
commit in Actions. To verify unattended operation, let the next eligible PR
merge and wait for the journal to record its new commit. The updater checks
the frontend's HTTP loopback and proxies both API probes through its Nginx.
The public HTTPS checks above also exercise the external proxy and certificate.

## Backups and schema compatibility

The service takes a consistent SQLite online backup before applying an image
pair. Python's SQLite backup API includes committed WAL data, and the service
runs `PRAGMA quick_check` before promoting the local backup file. The default
location is `/var/lib/utcn-research-deploy/backups`, with mode `0700` for the
directory and `0600` for files. By default it keeps seven successful snapshots.
Monitor free space and include this directory in encrypted off-host backups.

MinIO runs independently. Schedule a daily backup under an approved university
backup account with read/list access to the application bucket. Use encrypted
staging, an encrypted off-host repository with restricted access, and retention
approved for student data. For example, with `mc`, `restic`, and a configured
read-only MinIO alias, run this from a private backup job. Set
`ENCRYPTED_STAGING_DIR`, `MINIO_BACKUP_SOURCE` (the alias and bucket), and the
restic repository and credentials through the backup service's private
configuration:

```bash
set -euo pipefail
umask 077
stage=$(mktemp -d "$ENCRYPTED_STAGING_DIR/utcn-research.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/objects"
mc mirror "$MINIO_BACKUP_SOURCE" "$stage/objects"
restic backup --tag utcn-research-objects "$stage/objects"
restic check
```

That example saves current object contents. If you rely on historical versions,
object lock, IAM policy, or bucket configuration, also back those up with
a version-aware MinIO replication or backup facility. Verify restoration
regularly to isolated storage, including a sample download and a restored
SQLite integrity check. Keep both backups and backup credentials out of GitHub,
GHCR, and CI artifacts. For a coordinated recovery point before a high-risk
migration, take the app out of service and stop the API writers while capturing
both SQLite and the bucket. Separate live snapshots can reflect different
points in time.

`backend/index.js` starts schema initialization through `initDb()` on each API
start. `backend/db.js` creates missing tables, adds missing columns, and
backfills some existing values, including legacy application statuses and
profile timestamps. Initialization uses asynchronous SQLite calls and logs some
migration errors. Review any schema or data changes in the PR and test with a
representative older database. The previous API must work with the schema and
data the new API leaves behind. Use expand/contract changes across releases.
Plan destructive or incompatible changes as a separate maintenance operation
with a tested data recovery procedure.

An image rollback restores the API and frontend images. A database or bucket
restore is a separate operator action, with the application stopped and the
appropriate coordinated backups selected.

## Pause, rollback, and troubleshoot

To pause automatic updates and check whether an invocation is still running:

```bash
sudo systemctl disable --now utcn-research-deploy.timer
systemctl status utcn-research-deploy.service
```

Wait for a running invocation to finish. To restore the saved previous image
pair, use the same local lock and Compose configuration:

```bash
sudo systemd-run --wait --collect \
  --property=EnvironmentFile=/etc/utcn-research-deploy.env \
  --property=StateDirectory=utcn-research-deploy \
  --property=StateDirectoryMode=0700 \
  /usr/local/lib/utcn-research-deploy/pull-deploy.sh --rollback
```

Keep the timer disabled until GHCR's production pointer or a new release is
ready to use. The timer will otherwise reapply the approved release. Keep the
local images identified in `state.json`, including the
`utcn-research-deploy-api` and `utcn-research-deploy-frontend` rollback tags.
When reclaiming Docker space, preserve the current and previous image IDs and
any pending rollback pair. Avoid broad pruning while deployment is active.

- **No release in GHCR.** The `:production` tag first appears after an eligible PR
  is merged and its publish job succeeds. Check that every required check
  passed and the run's commit is still `main` HEAD. Fix
  package access before retrying an eligible run. A new approved PR can
  produce a fresh release if the tested artifacts have expired.
- **Unauthorized or inaccessible GHCR.** Verify root's Docker login and
  access to all three packages. Check DNS, TLS certificates and port 443
  egress from the VM, including GHCR's redirected blob downloads.
- **Volume, network, port, or environment mismatch.** Recheck the Compose
  labels against `/etc/utcn-research-deploy.env` and supply every existing
  Compose file and the matching environment file. If MinIO is stopped
  after a host restart, bring it up using the existing operations procedure.
- **Failed build or release.** Invalid manifests, pull failures and revision
  mismatches leave the running pair in place. A failed recreation or proxy
  check triggers image rollback and defers the rejected pair for 30 minutes
  by default. An interrupted or failed rollback leaves a pending record,
  which the next invocation tries to recover before reading GHCR. If the
  previous pair still fails, pause the timer and inspect the API and
  frontend logs and the state file.
- **Deployment code or Compose changes.** Pause the timer, let the service
  finish, update the trusted VM checkout and rerun the installer. Run the
  preflight before starting or enabling the timer again. Keep the same
  Compose project and persistent volumes.

The updater recreates the API first and then Nginx so Nginx re-resolves the
API address. Allow for a brief interruption. It scopes Compose updates to
`api` and `frontend`, with dependencies, local builds, and implicit image
pulls disabled. During recreation it declares the existing Compose networks
and named volumes as external resources so Compose only attaches to them.

## Local verification

```bash
for script in deployment/*.sh; do bash -n "$script" || exit; done
python3 -B -m unittest discover -s deployment/tests -v

docker build -t utcn-research-ci/api:tested backend
docker build -t utcn-research-ci/frontend:tested tucn-research-opportunities
deployment/smoke-release.sh utcn-research-ci/api:tested utcn-research-ci/frontend:tested
```

The smoke test creates a random Compose project, temporary named volumes, and
an internal network with no published ports or SMTP credentials. It verifies
`/`, `/api/health`, and `/api/opportunities`, and the API's S3 client writes,
reads and deletes a test object. Since the old public MinIO container tags are
unavailable, the smoke stack uses a fixture built from checksum-verified MinIO
and `mc` release binaries. [MinIO binary release](https://github.com/minio/minio/releases/tag/RELEASE.2025-09-07T16-13-09Z) [mc binary release](https://github.com/minio/mc/releases/tag/RELEASE.2025-08-13T08-35-41Z)
