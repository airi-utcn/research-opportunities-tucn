"""Install a tested GHCR image pair into the existing, local Compose stack."""

import argparse
from contextlib import closing
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time

IMAGE_ROOT = "ghcr.io/airi-utcn/research-opportunities-tucn"
RELEASE_REPO = IMAGE_ROOT + "-release"
ARTIFACT_TYPE = "application/vnd.airi-utcn.research-release.v1"
IMAGE_MANIFEST_TYPE = "application/vnd.oci.image.manifest.v1+json"
DIGEST = r"sha256:[0-9a-f]{64}"
REVISION = "org.opencontainers.image.revision"
APPS = ("api", "frontend")
DOCKER = ("docker", "--host", "unix:///var/run/docker.sock")
PROTECTED_ENV = (
    "DB_PATH", "NODE_ENV", "STORAGE_PROVIDER", "S3_ENDPOINT", "S3_BUCKET",
    "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_REGION", "S3_FORCE_PATH_STYLE",
    "COOKIE_SECURE", "COOKIE_DOMAIN", "COOKIE_SAME_SITE", "AUTH_COOKIE_NAME",
    "CSRF_COOKIE_NAME", "CORS_ORIGIN", "PUBLIC_APP_URL", "JWT_SECRET", "CSRF_SECRET",
)


class DeployError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise DeployError(message)


def log(message):
    print(message, flush=True)


def command(*args, timeout=30, capture=True, private=False, env=None):
    try:
        result = subprocess.run(
            args, check=True, timeout=timeout, env=env,
            stdout=subprocess.PIPE if capture else None,
            stderr=subprocess.PIPE if private else None,
        )
        return result.stdout
    except (subprocess.SubprocessError, OSError) as exc:
        # Docker config/inspect output can contain production credentials.
        label = "Compose configuration or Docker inspection" if private else " ".join(args)
        raise DeployError(f"{label} failed ({type(exc).__name__}).") from None


def docker(*args, **kwargs):
    return command(*DOCKER, *args, **kwargs)


def json_document(raw, limit):
    def unique_keys(pairs):
        values = dict(pairs)
        if len(values) != len(pairs):
            raise ValueError("Duplicate JSON key")
        return values

    require(len(raw) <= limit, "Release metadata exceeds its size limit.")
    try:
        parsed = json.loads(raw, object_pairs_hook=unique_keys)
    except (ValueError, UnicodeError):
        raise DeployError("Invalid release JSON.") from None
    require(isinstance(parsed, dict), "Release metadata must be a JSON object.")
    return parsed


def parse_release(raw):
    release = json_document(raw, 4096)
    require(
        set(release) == {"schema", "commit", "images"}
        and type(release["schema"]) is int and release["schema"] == 1
        and isinstance(release["commit"], str) and re.fullmatch(r"[a-f0-9]{40}", release["commit"])
        and isinstance(release["images"], dict) and set(release["images"]) == set(APPS),
        "Invalid release schema, revision, or image pair.",
    )
    for app, ref in release["images"].items():
        require(isinstance(ref, str) and re.fullmatch(re.escape(f"{IMAGE_ROOT}-{app}@") + DIGEST, ref),
                f"Invalid immutable image reference for {app}.")
    return release


def fetch_release():
    docker_config = Path(os.environ.get("DOCKER_CONFIG", Path.home() / ".docker")) / "config.json"
    auth = ["--registry-config", str(docker_config)] if docker_config.is_file() else []
    oci = json_document(command("oras", "manifest", "fetch", *auth, RELEASE_REPO + ":production"), 16384)
    layers = oci.get("layers")
    require(
        oci.get("schemaVersion") == 2 and oci.get("mediaType") == IMAGE_MANIFEST_TYPE
        and oci.get("artifactType") == ARTIFACT_TYPE
        and isinstance(layers, list) and len(layers) == 1 and isinstance(layers[0], dict),
        "Invalid OCI production release artifact.",
    )
    layer = layers[0]
    digest, size = layer.get("digest"), layer.get("size")
    require(
        layer.get("mediaType") == "application/json" and isinstance(digest, str)
        and re.fullmatch(DIGEST, digest) and type(size) is int and 0 < size <= 4096,
        "Invalid release document descriptor.",
    )
    raw = command("oras", "blob", "fetch", *auth, "--output", "-", f"{RELEASE_REPO}@{digest}")
    require(len(raw) == size and "sha256:" + hashlib.sha256(raw).hexdigest() == digest,
            "Release document does not match the advertised digest.")
    return parse_release(raw)


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def number_setting(key, default, minimum, maximum):
    value = os.environ.get(key, str(default))
    require(re.fullmatch(r"[0-9]{1,9}", value) and minimum <= int(value) <= maximum,
            f"Invalid {key}.")
    return int(value)


def atomic_json(path, value):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            json.dump(value, output, sort_keys=True, indent=2)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def online_backup(source, directory, wait, retention):
    directory.mkdir(mode=0o700, exist_ok=True)
    require(not directory.is_symlink() and directory.stat().st_uid == os.geteuid()
            and stat.S_IMODE(directory.stat().st_mode) == 0o700, "SQLite backup directory must be private.")
    require(source.is_file(), "The live SQLite file is missing.")
    require(shutil.disk_usage(directory).free >= 2 * source.stat().st_size,
            "Insufficient space for a consistent SQLite backup.")
    with tempfile.NamedTemporaryFile(prefix=".sqlite-", dir=directory, delete=False) as temporary:
        path = Path(temporary.name)
    destination = directory / (time.strftime("sqlite-%Y%m%dT%H%M%SZ-", time.gmtime()) + path.name[8:] + ".sqlite")
    deadline = time.monotonic() + wait

    def progress(_status, _remaining, _total):
        require(time.monotonic() < deadline, "SQLite backup timed out.")

    try:
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as live:
            with closing(sqlite3.connect(path)) as copy:
                live.backup(copy, pages=128, progress=progress)
                require(copy.execute("PRAGMA quick_check").fetchall() == [("ok",)], "SQLite backup failed quick_check.")
        with path.open("rb") as saved:
            os.fsync(saved.fileno())
        path.replace(destination)
        for old in sorted(directory.glob("sqlite-*.sqlite"))[:-retention]:
            old.unlink()
    finally:
        path.unlink(missing_ok=True)
    log(f"Online SQLite backup verified and saved at {destination}.")


class Deployment:
    def __init__(self):
        self.arch = {"x86_64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine())
        require(self.arch is not None, "Production images require an amd64 or arm64 VM.")
        self.project = os.environ.get("COMPOSE_PROJECT_NAME", "")
        require(re.fullmatch(r"[a-z0-9][a-z0-9_-]*", self.project), "Set the existing COMPOSE_PROJECT_NAME.")
        self.app_dir = Path(os.environ.get("APP_DIR", "")).resolve()
        require(bool(os.environ.get("APP_DIR")), "Set APP_DIR to the existing Compose directory.")
        env_file = (self.app_dir / os.environ.get("DEPLOY_ENV_FILE", ".env")).resolve()
        files = os.environ.get("DEPLOY_COMPOSE_FILES", "docker-compose.yml").split(":")
        require(all(files), "DEPLOY_COMPOSE_FILES contains an empty entry.")
        overlay = Path(__file__).resolve().with_name("docker-compose.vm.yml")
        if not overlay.is_file():
            overlay = Path(__file__).resolve().parents[1] / "docker-compose.vm.yml"
        files = [self.app_dir / name for name in files] + [overlay]
        require(env_file.is_file() and all(path.is_file() for path in files), "Missing .env or Compose file.")
        self.compose_args = ["compose", "--project-name", self.project, "--project-directory", str(self.app_dir),
                             "--env-file", str(env_file)]
        for path in files:
            self.compose_args.extend(("-f", str(path)))
        self.state_dir = Path(os.environ.get("STATE_DIRECTORY", "/var/lib/utcn-research-deploy"))
        self.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        require(not self.state_dir.is_symlink() and self.state_dir.stat().st_uid == os.geteuid()
                and stat.S_IMODE(self.state_dir.stat().st_mode) == 0o700, "Deployment state directory must be private.")
        self.state_path = self.state_dir / "state.json"
        self.wait = number_setting("DEPLOY_WAIT_SECONDS", 90, 1, 180)
        self.cooldown = number_setting("FAILED_COOLDOWN_SECONDS", 1800, 60, 86400)
        self.min_free = number_setting("MIN_FREE_MB", 5120, 1, 10000000) * 1024**2
        self.retention = number_setting("SQLITE_BACKUP_KEEP", 7, 1, 365)
        self.state = {}

    def compose(self, refs, *args, resources=None, **kwargs):
        env = os.environ.copy()
        env.update({f"RESEARCH_{app.upper()}_IMAGE": ref for app, ref in refs.items()})
        overlays = ("-f", resources) if resources else ()
        return docker(*self.compose_args, *overlays, *args, env=env, **kwargs)

    def plan(self):
        placeholders = {app: f"{IMAGE_ROOT}-{app}:placeholder" for app in APPS}
        result = self.compose(placeholders, "config", "--format", "json", private=True)
        plan = json.loads(result)
        require(plan.get("name") == self.project and all(
            service in plan.get("services", {}) for service in (*APPS, "minio")
        ), "Compose configuration is missing the existing project or services.")
        api_env = plan["services"]["api"].get("environment", {})
        require(
            api_env.get("NODE_ENV") == "production" and api_env.get("COOKIE_SECURE") == "true"
            and api_env.get("STORAGE_PROVIDER") == "s3"
            and str(api_env.get("PUBLIC_APP_URL", "")).startswith("https://"),
            "The existing API configuration must use production mode, secure cookies, HTTPS, and S3.",
        )
        expected = f"linux/{self.arch}"
        supported = {expected, "linux/arm64/v8"} if self.arch == "arm64" else {expected}
        require(all(plan["services"][app].get("platform", expected) in supported for app in APPS),
                "The application services must use the VM's native Linux architecture.")
        return plan

    def container(self, service):
        ids = docker(
            "ps", "-aq", "--filter", f"label=com.docker.compose.project={self.project}",
            "--filter", f"label=com.docker.compose.service={service}",
            "--filter", "label=com.docker.compose.oneoff=False",
        ).split()
        require(len(ids) <= 1, f"Expected a single {service} container in {self.project}.")
        if not ids:
            return None
        return json.loads(docker("container", "inspect", ids[0].decode(), private=True))[0]

    def inspect_stack(self, plan, recovering=False):
        containers = {service: self.container(service) for service in (*APPS, "minio")}
        for service, container in containers.items():
            if container is None and recovering and service in APPS:
                continue
            require(container is not None, f"Existing {service} container missing from project {self.project}.")
            validate_container(plan, service, container)
        require(containers["minio"]["State"]["Running"], "Existing MinIO container must be running.")
        api_data = named_data_volume(plan, "api")
        minio_data = named_data_volume(plan, "minio")
        require(api_data != minio_data, "API and MinIO must have separate existing data volumes.")
        for volume in (api_data, minio_data):
            docker("volume", "inspect", volume, private=True)
        return containers

    def disk_space(self):
        root = docker("info", "--format", "{{.DockerRootDir}}").decode().strip()
        require(Path(root).is_absolute(), "Unable to determine local Docker storage location.")
        for location in (Path(root), self.state_dir):
            require(shutil.disk_usage(location).free >= self.min_free, f"Insufficient free space at {location}.")

    def sqlite_path(self, plan):
        volume_name = named_data_volume(plan, "api")
        volume = json.loads(docker("volume", "inspect", volume_name, private=True))[0]
        require(volume["Driver"] == "local" and Path(volume["Mountpoint"]).is_absolute(),
                "The SQLite backup requires a local Docker volume.")
        mountpoint = Path(volume["Mountpoint"]).resolve()
        path = PurePosixPath(plan["services"]["api"]["environment"]["DB_PATH"])
        require(path.is_relative_to("/data"), "DB_PATH must be inside the existing API /data volume.")
        source = (mountpoint / path.relative_to("/data")).resolve()
        require(source.is_relative_to(mountpoint), "The SQLite file resolves outside the data volume.")
        require(source.is_file(), "The live SQLite file is missing.")
        return source

    def backup(self, plan):
        online_backup(self.sqlite_path(plan), self.state_dir / "backups", self.wait, self.retention)

    def save(self):
        atomic_json(self.state_path, self.state)

    def pair_refs(self, images):
        refs = {}
        for app in APPS:
            image = images[app]
            require(re.fullmatch(DIGEST, image), f"Invalid {app} image ID in rollback state.")
            tag = f"utcn-research-deploy-{app}:{image.split(':', 1)[1]}"
            docker("image", "tag", image, tag)
            refs[app] = tag
        return refs

    def healthy(self, images, retry):
        deadline = time.monotonic() + (self.wait if retry else 0)
        while True:
            try:
                containers = {app: self.container(app) for app in APPS}
                if all(
                    container and container["Image"] == images[app] and container["State"]["Running"]
                    and container["State"].get("Health", {}).get("Status", "healthy") == "healthy"
                    for app, container in containers.items()
                ) and proxy_healthy(containers["frontend"]["Id"]):
                    return True
            except DeployError:
                if retry:
                    log("Waiting for both application containers and the frontend proxy.")
            if time.monotonic() >= deadline:
                return False
            time.sleep(min(2, max(0, deadline - time.monotonic())))

    def recreate(self, plan, refs, images):
        flags = ("--detach", "--no-build", "--no-deps", "--pull", "never", "--force-recreate")
        with tempfile.NamedTemporaryFile(mode="w", suffix=".yml", dir=self.state_dir) as resources:
            resources.write(external_resources(plan))
            resources.flush()
            # Nginx resolves its upstream when it starts. Always recreate it after the API.
            for app in APPS:
                log(f"Recreating {app} in Compose project {self.project}.")
                self.compose(refs, "up", *flags, app, resources=resources.name, timeout=self.wait, capture=False)
        require(self.healthy(images, retry=True), "Frontend proxy or application container health check failed.")

    def restore_pending(self, plan):
        pending = self.state["pending"]
        require(pending["plan"] == fingerprint(plan), "Compose configuration changed during deployment. Inspect pending state before recovery.")
        images = pending["rollback"]["ids"]
        log("Restoring the previous API and frontend images.")
        self.recreate(plan, self.pair_refs(images), images)
        self.state["current"] = pending["rollback"]
        del self.state["pending"]
        self.save()
        log("Previous image pair is healthy. SQLite and object data stayed in place.")

    def apply_pair(self, plan, current, target, refs):
        self.backup(plan)
        self.pair_refs(current["ids"])
        self.state["pending"] = {"rollback": current, "plan": fingerprint(plan)}
        self.save()
        try:
            self.recreate(plan, refs, target["ids"])
        except DeployError:
            log("Deployment failed health checks or container recreation. Starting image rollback.")
            self.restore_pending(plan)
            raise
        self.state["previous"] = current
        self.state["current"] = target
        self.state.pop("failed", None)
        del self.state["pending"]
        self.save()

    def deploy(self, rollback=False, check=False):
        lock = self.state_dir / "deploy.lock"
        with lock.open("a") as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                log("Another local deployment holds the lock.")
                return
            if self.state_path.is_file():
                self.state = json.loads(self.state_path.read_text())
            plan = self.plan()
            pending = "pending" in self.state
            containers = self.inspect_stack(plan, recovering=pending)
            if check:
                self.disk_space()
                self.sqlite_path(plan)
                log(f"Configuration and existing persistence verified for {self.project}.")
                return
            if pending:
                log("Found an interrupted deployment. Recovering the previous pair before checking GHCR.")
                self.restore_pending(plan)
                return

            current = self.state.get("current", {})
            ids = {app: containers[app]["Image"] for app in APPS}
            if ids != current.get("ids"):
                current = {"ids": ids}
            if rollback:
                previous = self.state.get("previous")
                require(previous is not None, "There is no recorded previous image pair.")
                if ids == previous["ids"] and self.healthy(ids, retry=False):
                    log("The previous image pair is already healthy.")
                    return
                self.disk_space()
                self.apply_pair(plan, current, previous, self.pair_refs(previous["ids"]))
                log("Manual image rollback is healthy.")
                return

            release = fetch_release()
            key = fingerprint(release)
            if current.get("release") == release and self.healthy(ids, retry=False):
                log(f"Production release {release['commit']} is already healthy.")
                return
            failed = self.state.get("failed", {})
            if key == failed.get("key") and time.time() - failed["time"] < self.cooldown:
                log(f"Release {release['commit']} is in the failure cooldown.")
                return
            log(f"Checking production release {release['commit']}.")
            target = {"release": release, "ids": {}}
            try:
                self.disk_space()
                for app, ref in release["images"].items():
                    docker("pull", "--platform", f"linux/{self.arch}", ref, timeout=300, capture=False)
                    image = json.loads(docker("image", "inspect", ref, private=True))[0]
                    require(image["Os"] == "linux" and image["Architecture"] == self.arch,
                            f"Unsupported platform on {app} release image.")
                    require((image["Config"].get("Labels") or {}).get(REVISION) == release["commit"],
                            f"Revision mismatch on {app} release image.")
                    target["ids"][app] = image["Id"]
                # Persist the cooldown before changing containers so interrupted upgrades are also deferred.
                self.state["failed"] = {"key": key, "time": int(time.time())}
                if target["ids"] != ids or not self.healthy(ids, retry=False):
                    self.apply_pair(plan, current, target, release["images"])
                else:
                    self.state["current"] = target
                    self.state.pop("failed", None)
                    self.save()
            except (DeployError, OSError, sqlite3.Error):
                self.state["failed"] = {"key": key, "time": int(time.time())}
                self.save()
                raise
            log(f"Deployment healthy for production release {release['commit']}.")


def external_resources(plan):
    # External resources must exist and Compose cannot reconcile their lifecycle.
    lines = []
    for kind in ("networks", "volumes"):
        resources = plan.get(kind, {})
        if resources:
            lines.append(f"{kind}:")
            for key, resource in resources.items():
                options = json.dumps({"external": True, "name": resource["name"]})
                lines.append(f"  {json.dumps(key)}: !override {options}")
    return "\n".join(lines) + "\n"


def named_data_volume(plan, service):
    mounts = plan["services"][service].get("volumes", [])
    matches = [mount for mount in mounts if mount["target"] == "/data" and mount["type"] == "volume"]
    require(len(matches) == 1 and matches[0].get("source"), f"{service} must use a named volume at /data.")
    return plan["volumes"][matches[0]["source"]]["name"]


def validate_container(plan, service, container):
    spec = plan["services"][service]
    live_mounts = {mount["Destination"]: mount for mount in container["Mounts"]}
    configured_targets = {mount["target"] for mount in spec.get("volumes", [])}
    for target in live_mounts.keys() - configured_targets:
        # The API Dockerfile declares an anonymous /app/data mount distinct from DB_PATH.
        mount = live_mounts[target]
        require(service == "api" and target == "/app/data" and mount["Type"] == "volume"
                and re.fullmatch(r"[a-f0-9]{64}", mount.get("Name", "")),
                f"Existing {service} mount at {target} is missing from the Compose files.")
    for mount in spec.get("volumes", []):
        target = mount["target"]
        live = live_mounts.get(target, {})
        source = mount.get("source")
        expected_source = plan["volumes"][source]["name"] if mount["type"] == "volume" and source else source
        actual_source = live.get("Name") if mount["type"] == "volume" else live.get("Source")
        require(
            live.get("Type") == mount["type"] and (not source or expected_source == actual_source)
            and live.get("RW") == (not mount.get("read_only", False)),
            f"Configured {service} mount at {target} differs from the existing container.",
        )
    networks = {plan["networks"][name]["name"] for name in spec.get("networks", {})}
    require(networks and networks == set(container["NetworkSettings"]["Networks"]),
            f"Configured {service} networks differ from the existing container.")
    expected_ports = {
        (f"{port['target']}/{port.get('protocol', 'tcp')}", port.get("host_ip", ""), str(port.get("published", "")))
        for port in spec.get("ports", [])
    }
    live_ports = {
        (target, entry["HostIp"], entry["HostPort"])
        for target, entries in (container["HostConfig"].get("PortBindings") or {}).items() for entry in entries
    }
    require(expected_ports == live_ports, f"Configured {service} ports differ from the existing container.")
    if service == "api":
        live_env = dict(item.split("=", 1) for item in container["Config"]["Env"])
        next_env = spec["environment"]
        for key in PROTECTED_ENV:
            if key in live_env or key in next_env:
                require(live_env.get(key) == next_env.get(key), f"Configured API setting {key} differs from the existing container.")


def proxy_healthy(frontend):
    def get(path):
        return docker("exec", frontend, "wget", "-T", "4", "-qO-", "http://127.0.0.1" + path,
                      private=True, timeout=6)
    try:
        return (b"<html" in get("/").lower()
                and json.loads(get("/api/health"))["ok"] is True
                and isinstance(json.loads(get("/api/opportunities"))["opportunities"], list))
    except (DeployError, ValueError, KeyError, TypeError):
        return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--check", action="store_true", help="check the existing configuration without deploying")
    modes.add_argument("--rollback", action="store_true", help="restore the previous local image pair")
    args = parser.parse_args()
    try:
        Deployment().deploy(rollback=args.rollback, check=args.check)
    except (DeployError, OSError, sqlite3.Error, ValueError, KeyError, TypeError) as exc:
        print(f"Deployment stopped: {exc}", file=sys.stderr, flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
