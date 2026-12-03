import copy
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch

from deployment import merged_pr
from deployment import pull_deploy as deploy


COMMIT = "a" * 40
PROJECT = "research-existing"
OLD_IDS = {"api": "sha256:" + "1" * 64, "frontend": "sha256:" + "2" * 64}
NEW_IDS = {"api": "sha256:" + "3" * 64, "frontend": "sha256:" + "4" * 64}
RELEASE = {
    "schema": 1,
    "commit": COMMIT,
    "images": {
        "api": deploy.IMAGE_ROOT + "-api@sha256:" + "a" * 64,
        "frontend": deploy.IMAGE_ROOT + "-frontend@sha256:" + "b" * 64,
    },
}


class ReleaseTests(unittest.TestCase):
    def test_only_exact_main_merge_in_this_repo_is_eligible(self):
        repo = "airi-utcn/research-opportunities-tucn"
        api = Mock()
        api.pages.return_value = [{"number": 123}]
        pr = {"merged": True, "merge_commit_sha": COMMIT, "base": {"ref": "main", "repo": {"full_name": repo}}}
        api.get.return_value = pr
        self.assertEqual(merged_pr.merged_pr(api, repo, COMMIT), 123)
        api.get.assert_called_with(f"/repos/{repo}/pulls/123")

        for changes in (
            {"merged": False},
            {"merge_commit_sha": "b" * 40},
            {"base": {"ref": "development", "repo": {"full_name": repo}}},
            {"base": {"ref": "main", "repo": {"full_name": "other/repo"}}},
        ):
            with self.subTest(changes=changes):
                api.get.return_value = dict(pr, **changes)
                self.assertIsNone(merged_pr.merged_pr(api, repo, COMMIT))
        api.pages.return_value = []
        self.assertIsNone(merged_pr.merged_pr(api, repo, COMMIT))

    def test_github_api_failure_fails_closed(self):
        api = Mock()
        api.pages.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            merged_pr.merged_pr(api, "airi-utcn/research-opportunities-tucn", COMMIT)

    def test_manifest_validation_rejects_bad_schema_repositories_and_refs(self):
        valid = json.dumps(RELEASE).encode()
        self.assertEqual(deploy.parse_release(valid), RELEASE)
        invalid = [
            valid.replace(b'"schema": 1', b'"schema": 2'),
            valid.replace(b'"schema": 1', b'"schema": true'),
            valid.replace(b'"schema": 1', b'"schema": 1, "schema": 1'),
            valid.replace(COMMIT.encode(), b"incomplete"),
            valid.replace(b"ghcr.io", b"registry.example", 1),
            valid.replace(b"-frontend@", b"-api@", 1),
            valid.replace(b"@sha256:" + b"a" * 64, b":production"),
            json.dumps(dict(RELEASE, images={"api": RELEASE["images"]["api"]})).encode(),
            b"x" * 4097,
        ]
        for raw in invalid:
            with self.subTest(raw=raw[:160]), self.assertRaises(deploy.DeployError):
                deploy.parse_release(raw)

    def test_oci_manifest_fetches_only_the_verified_release_blob(self):
        raw = json.dumps(RELEASE).encode()
        digest = "sha256:" + hashlib.sha256(raw).hexdigest()
        manifest = {
            "schemaVersion": 2,
            "mediaType": deploy.IMAGE_MANIFEST_TYPE,
            "artifactType": deploy.ARTIFACT_TYPE,
            "layers": [{"size": len(raw), "mediaType": "application/json", "digest": digest}],
        }
        descriptor = json.dumps(manifest).encode()
        with patch.object(deploy, "command", side_effect=[descriptor, raw]) as commands:
            self.assertEqual(deploy.fetch_release(), RELEASE)
            self.assertEqual(commands.call_args_list[0].args[-1], deploy.RELEASE_REPO + ":production")
            self.assertEqual(commands.call_args_list[1].args[-1], deploy.RELEASE_REPO + "@" + digest)
        with patch.object(deploy, "command", side_effect=[descriptor, bytes(len(raw))]):
            with self.assertRaisesRegex(deploy.DeployError, "advertised digest"):
                deploy.fetch_release()

        manifest["layers"][0]["size"] = 5000
        with patch.object(deploy, "command", return_value=json.dumps(manifest).encode()) as commands:
            with self.assertRaisesRegex(deploy.DeployError, "Invalid release document descriptor"):
                deploy.fetch_release()
            commands.assert_called_once()

    def test_proxy_health_requires_html_and_both_json_endpoints(self):
        for replies, healthy in [
            ([b"<html>", b'{"ok":true}', b'{"opportunities":[]}'], True),
            ([b"<html>", b'{"ok":false}'], False),
            ([b"<html>", b'{"ok":true}', b"<html>"], False),
        ]:
            with self.subTest(replies=replies), patch.object(deploy, "docker", side_effect=replies):
                self.assertIs(deploy.proxy_healthy("frontend"), healthy)


class RunningStackTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        (self.root / ".env").touch()
        (self.root / "docker-compose.yml").touch()
        self.database_dir = self.root / "api-data"
        self.database_dir.mkdir()
        self.database = self.database_dir / "data.sqlite"
        self.writer = sqlite3.connect(self.database)
        self.addCleanup(self.writer.close)
        self.writer.execute("PRAGMA journal_mode=WAL")
        self.writer.execute("PRAGMA wal_autocheckpoint=0")
        self.writer.execute("CREATE TABLE fixture (id INTEGER PRIMARY KEY)")
        self.writer.execute("INSERT INTO fixture VALUES (42)")
        self.writer.commit()

        self.env = {
            "APP_DIR": str(self.root),
            "COMPOSE_PROJECT_NAME": PROJECT,
            "STATE_DIRECTORY": str(self.root / "state"),
            "MIN_FREE_MB": "1",
        }
        self.addCleanup(patch.stopall)
        patch.dict(os.environ, self.env, clear=True).start()
        self.deployer = deploy.Deployment()
        self.deployer.wait = 1
        self.api_env = {
            "DB_PATH": "/data/data.sqlite", "NODE_ENV": "production",
            "COOKIE_SECURE": "true", "STORAGE_PROVIDER": "s3", "PUBLIC_APP_URL": "https://example.invalid",
        }
        self.plan = {
            "name": PROJECT,
            "services": {
                "api": {
                    "environment": self.api_env,
                    "volumes": [{"source": "sqlite", "target": "/data", "type": "volume"}],
                    "networks": {"app": None},
                },
                "frontend": {
                    "ports": [{"target": 80, "published": "8080", "protocol": "tcp"}],
                    "networks": {"app": None},
                },
                "minio": {
                    "volumes": [{"source": "storage", "target": "/data", "type": "volume"}],
                    "networks": {"app": None},
                },
            },
            "volumes": {"sqlite": {"name": "live_sqlite"}, "storage": {"name": "live_minio"}},
            "networks": {"app": {"name": "live_network"}},
        }
        self.containers = {
            service: {
                "Id": service, "Image": OLD_IDS.get(service, "minio-id"),
                "State": {"Running": True},
                "Mounts": [],
                "HostConfig": {"PortBindings": {}},
                "NetworkSettings": {"Networks": {"live_network": {}}},
                "Config": {"Env": [f"{key}={value}" for key, value in self.api_env.items()]},
            }
            for service in ("api", "frontend", "minio")
        }
        self.containers["api"]["Mounts"] = [
            {"Destination": "/data", "Type": "volume", "Name": "live_sqlite", "RW": True},
            {"Destination": "/app/data", "Type": "volume", "Name": "0" * 64, "RW": True},
        ]
        self.containers["minio"]["Mounts"] = [
            {"Destination": "/data", "Type": "volume", "Name": "live_minio", "RW": True},
        ]
        self.containers["frontend"]["HostConfig"]["PortBindings"] = {
            "80/tcp": [{"HostIp": "", "HostPort": "8080"}],
        }
        self.existing_containers = copy.deepcopy(self.containers)
        self.pulls = []
        self.tags = {}
        self.recreates = []
        self.pull_error = None
        self.bad_revision = None
        self.unhealthy = set()
        self.interrupt = False
        self.compose_invocations = []
        self.fetch = patch.object(deploy, "fetch_release", return_value=RELEASE).start()
        patch.object(deploy, "proxy_healthy", side_effect=self.probe).start()
        patch.object(deploy, "docker", side_effect=self.docker).start()

    def docker(self, *args, **kwargs):
        if args[0] == "compose":
            self.assertEqual(args[2], PROJECT)
            self.assertEqual(args[6], str(self.root / ".env"))
            self.compose_invocations.append(args)
            if args[11] == "config":
                return json.dumps(self.plan).encode()
            self.assertEqual(args[11], "-f")
            resources = Path(args[12]).read_text()
            for name in ("live_network", "live_sqlite", "live_minio"):
                self.assertIn(f'!override {{"external": true, "name": "{name}"}}', resources)
            self.assertEqual(args[13], "up")
            self.assertEqual(args[14:-1], ("--detach", "--no-build", "--no-deps", "--pull", "never", "--force-recreate"))
            app = args[-1]
            self.assertIn(app, deploy.APPS)
            ref = kwargs["env"][f"RESEARCH_{app.upper()}_IMAGE"]
            if self.interrupt and app == "frontend":
                raise KeyboardInterrupt
            if ref == RELEASE["images"][app]:
                self.assertTrue(list((self.deployer.state_dir / "backups").glob("*.sqlite")))
                self.assertIn(RELEASE["images"]["api"], self.pulls)
                self.assertIn(RELEASE["images"]["frontend"], self.pulls)
                image = NEW_IDS[app]
            else:
                image = self.tags[ref]
            self.recreates.append((app, image))
            if app not in self.containers:
                self.containers[app] = copy.deepcopy(self.existing_containers[app])
            self.containers[app]["Image"] = image
            return None
        if args[0] == "ps":
            self.assertIn(f"label=com.docker.compose.project={PROJECT}", args)
            service = next(item.split("=")[-1] for item in args if item.startswith("label=com.docker.compose.service="))
            return service.encode() if service in self.containers else b""
        if args[:2] == ("container", "inspect"):
            return json.dumps([self.containers[args[2]]]).encode()
        if args[:2] == ("volume", "inspect"):
            self.assertIn(args[2], ("live_minio", "live_sqlite"))
            return json.dumps([{"Driver": "local", "Mountpoint": str(self.database_dir)}]).encode()
        if args[0] == "info":
            return str(self.root).encode()
        if args[0] == "pull":
            ref = args[-1]
            self.pulls.append(ref)
            if ref == self.pull_error:
                raise deploy.DeployError("registry unavailable")
            return None
        if args[:2] == ("image", "inspect"):
            ref = args[2]
            app = next(app for app, image_ref in RELEASE["images"].items() if ref == image_ref)
            labels = {deploy.REVISION: "f" * 40 if app == self.bad_revision else COMMIT}
            return json.dumps([{"Os": "linux", "Architecture": self.deployer.arch, "Id": NEW_IDS[app],
                                "Config": {"Labels": labels}}]).encode()
        if args[:2] == ("image", "tag"):
            self.tags[args[3]] = args[2]
            return None
        self.fail(f"Unexpected Docker operation: {args}")

    def probe(self, _frontend):
        return self.containers["frontend"]["Image"] not in self.unhealthy

    def test_success_preserves_named_volumes_network_ports_and_creates_private_wal_backup(self):
        initial = copy.deepcopy(self.containers)
        self.deployer.deploy()
        self.assertEqual(self.pulls, list(RELEASE["images"].values()))
        self.assertEqual(self.recreates, list(NEW_IDS.items()))
        self.assertEqual(self.deployer.state["current"], {"release": RELEASE, "ids": NEW_IDS})
        self.assertEqual(self.deployer.state["previous"]["ids"], OLD_IDS)
        self.assertEqual(self.containers["minio"], initial["minio"])
        for app in deploy.APPS:
            for field in ("Mounts", "NetworkSettings", "HostConfig"):
                self.assertEqual(self.containers[app][field], initial[app][field])
        backup, = (self.deployer.state_dir / "backups").glob("*.sqlite")
        self.assertEqual(backup.stat().st_mode & 0o777, 0o600)
        with closing(sqlite3.connect(backup)) as database:
            self.assertEqual(database.execute("SELECT id FROM fixture").fetchall(), [(42,)])

    def test_already_healthy_release_skips_pull_backup_and_recreation(self):
        self.deployer.deploy()
        self.pulls.clear()
        self.recreates.clear()
        self.deployer.deploy()
        self.assertEqual(self.pulls, [])
        self.assertEqual(self.recreates, [])
        self.assertEqual(len(list((self.deployer.state_dir / "backups").glob("*.sqlite"))), 1)

    def test_failed_second_pull_keeps_both_running_images(self):
        self.pull_error = RELEASE["images"]["frontend"]
        with self.assertRaisesRegex(deploy.DeployError, "registry unavailable"):
            self.deployer.deploy()
        self.assertEqual(self.pulls, list(RELEASE["images"].values()))
        self.assertEqual(self.recreates, [])
        self.assertFalse((self.deployer.state_dir / "backups").exists())
        self.assertIn("failed", self.deployer.state)

    def test_invalid_release_never_pulls_or_recreates(self):
        self.fetch.side_effect = deploy.DeployError("invalid manifest")
        with self.assertRaisesRegex(deploy.DeployError, "invalid manifest"):
            self.deployer.deploy()
        self.assertEqual(self.pulls, [])
        self.assertEqual(self.recreates, [])

    def test_mismatched_image_revisions_never_change_running_services(self):
        self.bad_revision = "frontend"
        with self.assertRaisesRegex(deploy.DeployError, "Revision mismatch on frontend"):
            self.deployer.deploy()
        self.assertEqual(self.recreates, [])
        self.assertFalse((self.deployer.state_dir / "backups").exists())

    def test_health_failure_rolls_both_images_back_and_defers_same_release(self):
        self.unhealthy.add(NEW_IDS["frontend"])
        with self.assertRaisesRegex(deploy.DeployError, "health check failed"):
            self.deployer.deploy()
        self.assertEqual(self.recreates, list(NEW_IDS.items()) + list(OLD_IDS.items()))
        self.assertEqual(self.deployer.state["current"]["ids"], OLD_IDS)
        self.assertNotIn("pending", self.deployer.state)
        self.pulls.clear()
        self.deployer.deploy()
        self.assertEqual(self.pulls, [])

    def test_failed_rollback_retains_pending_record_for_offline_recovery(self):
        self.unhealthy.update([NEW_IDS["frontend"], OLD_IDS["frontend"]])
        with self.assertRaises(deploy.DeployError):
            self.deployer.deploy()
        self.assertIn("pending", self.deployer.state)
        self.unhealthy.clear()
        self.fetch.reset_mock()
        self.deployer.deploy()
        self.fetch.assert_not_called()
        self.assertNotIn("pending", self.deployer.state)
        self.assertEqual(self.deployer.state["current"]["ids"], OLD_IDS)

    def test_interrupted_recreation_recovers_before_contacting_registry(self):
        self.interrupt = True
        with self.assertRaises(KeyboardInterrupt):
            self.deployer.deploy()
        self.assertEqual(self.recreates, [("api", NEW_IDS["api"])])
        self.assertIn("pending", self.deployer.state)
        self.interrupt = False
        del self.containers["frontend"]
        self.fetch.reset_mock()
        self.deployer.deploy()
        self.fetch.assert_not_called()
        self.assertEqual(self.recreates[-2:], list(OLD_IDS.items()))

    def test_wrong_volume_fails_before_pull_and_cannot_create_empty_storage(self):
        self.plan["volumes"]["sqlite"]["name"] = "empty_new_volume"
        with self.assertRaisesRegex(deploy.DeployError, "mount at /data differs"):
            self.deployer.deploy()
        self.fetch.assert_not_called()
        self.assertEqual(self.recreates, [])

    def test_missing_custom_frontend_mount_fails_before_pull(self):
        self.containers["frontend"]["Mounts"].append(
            {"Destination": "/etc/nginx/conf.d/default.conf", "Source": "/vm/nginx.conf", "Type": "bind", "RW": False},
        )
        with self.assertRaisesRegex(deploy.DeployError, "missing from the Compose files"):
            self.deployer.deploy()
        self.fetch.assert_not_called()

    def test_manual_rollback_reuses_previous_pair_without_ghcr(self):
        self.deployer.deploy()
        self.fetch.reset_mock()
        self.deployer.deploy(rollback=True)
        self.fetch.assert_not_called()
        self.assertEqual(self.recreates[-2:], list(OLD_IDS.items()))
        self.assertEqual(self.deployer.state["current"]["ids"], OLD_IDS)


if __name__ == "__main__":
    unittest.main()
