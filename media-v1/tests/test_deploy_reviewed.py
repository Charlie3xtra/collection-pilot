"""Offline operator-tool tests. No real systemd command or deployment runs."""
import hashlib
import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest import mock

FILE = Path(__file__).resolve().parents[2] / "deploy-reviewed.py"
SPEC = importlib.util.spec_from_file_location("reviewed_deployment", FILE)
DEPLOY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DEPLOY)


def database(root):
    with sqlite3.connect(root / "collections.sqlite") as db:
        db.executescript("""
          CREATE TABLE items(key TEXT PRIMARY KEY,raw_json TEXT,analysis_status TEXT);
          INSERT INTO items VALUES('item','{"kept":true}','pending');
          CREATE TABLE bridge_jobs(id TEXT PRIMARY KEY,item_key TEXT,state TEXT);
          CREATE TABLE bridge_results(job_id TEXT,result_json TEXT,submitted_at TEXT);
          CREATE TABLE web_item_state(item_key TEXT PRIMARY KEY,notes TEXT,archived INTEGER);
          INSERT INTO web_item_state VALUES('item','keep my note',1);
          CREATE TABLE web_sessions(token_hash TEXT,expires_at INTEGER);
          INSERT INTO web_sessions VALUES('keep-session',9999999999999);
        """)


class ReviewedDeploymentTests(unittest.TestCase):
    def test_paths_and_code_inventory_exclude_linked_dependencies_and_data(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in DEPLOY.CODE_TREES:
                (root / name).mkdir()
                (root / name / "module.mjs").write_text("code")
            (root / "media-v1/data").mkdir()
            (root / "media-v1/data/private.json").write_text("private")
            (root / "node_modules").mkdir()
            (root / "node_modules/private.json").write_text("private")
            self.assertEqual(len(DEPLOY.inventory(root)), 3)
            with self.assertRaises(DEPLOY.DeploymentError):
                DEPLOY.safe_file(root, "../outside")
            try:
                (root / "bridge-v1/link.mjs").symlink_to(root / "media-v1/module.mjs")
            except OSError:
                return
            self.assertEqual(len(DEPLOY.inventory(root)), 3)
            with self.assertRaises(DEPLOY.DeploymentError):
                DEPLOY.safe_file(root, "bridge-v1/link.mjs")

    def test_reviewed_result_hashes_are_checked_before_running_release_gate(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            database(root)
            ids = sorted(DEPLOY.EXPECTED_IDS)
            (root / "validation-items.json").write_text(json.dumps(ids))
            review = {"approved": True, "items": []}
            with sqlite3.connect(root / "collections.sqlite") as db:
                for index, item_id in enumerate(ids):
                    result = json.dumps({"fixture": index})
                    db.execute("INSERT INTO bridge_jobs VALUES(?,?,?)", (str(index), item_id, "done"))
                    db.execute("INSERT INTO bridge_results VALUES(?,?,?)", (str(index), result, "2026-11-11T00:00:00Z"))
                    review["items"].append({"item_id": item_id, "result_sha256": hashlib.sha256(result.encode()).hexdigest()})
            (root / "seven-release-review.json").write_text(json.dumps(review))
            (root / "media-v1").mkdir()
            (root / "media-v1/release-check.mjs").write_text("fixture gate path")
            gate = {"automated_ready": True, "suite_valid": True, "case_count": 7,
                    "cases": [{"item_id": item_id, "blocking": []} for item_id in ids]}
            with mock.patch.object(DEPLOY, "run", return_value=json.dumps(gate)) as command:
                DEPLOY.validate_review(root)
                self.assertEqual(command.call_count, 1)
                review["items"][0]["result_sha256"] = "0" * 64
                (root / "seven-release-review.json").write_text(json.dumps(review))
                with self.assertRaises(DEPLOY.DeploymentError):
                    DEPLOY.validate_review(root)
                self.assertEqual(command.call_count, 1, "changed result must fail before any gate subprocess")

    def test_failed_health_restores_code_database_credentials_notes_and_timers(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            production, staging, home = base / "production", base / "staging", base / "home"
            for root in (production, staging, home):
                root.mkdir()
            database(production)
            for root in (production, staging):
                for name in DEPLOY.CODE_TREES:
                    (root / name).mkdir()
            (production / "web-ui/server.mjs").write_text("old-web-code")
            (staging / "web-ui/server.mjs").write_text("new-web-code")
            (staging / "media-v1/promote-seven.mjs").write_text("fixture promotion path")
            (production / "agent-compatibility").mkdir()
            (production / "agent-compatibility/mcp-dispatch.mjs").write_text("existing-dispatcher")
            original_worker = {"argv": ["node", "agy-file.mjs", "--model", "gemini-test"]}
            original_pipeline = {"batch_size": 2, "concurrency": 1, "daily_limit": 24}
            for name, value in (("analysis-worker.json", original_worker), ("pipeline-config.json", original_pipeline), ("agent-models.json", {"models": ["gemini-test"]})):
                (production / name).write_text(json.dumps(value))
            (production / "web-auth.json").write_text("credential-bytes-unchanged")
            (production / "web-access.txt").write_text("access-bytes-unchanged")
            before = DEPLOY.protected_state(production)
            calls = []

            class FakeSystemd:
                def state(self, unit):
                    return {"enabled": "enabled", "active": "active"}

                def call(self, *args, **kwargs):
                    calls.append(args)
                    if args[0] == "show":
                        return str(production)
                    return ""

                def restore_timer(self, unit, state):
                    calls.append(("restore", unit, state["enabled"], state["active"]))

            def fake_run(argv, **kwargs):
                if "--from" in list(map(str, argv)):
                    with sqlite3.connect(production / "collections.sqlite") as db:
                        db.execute("UPDATE items SET analysis_status='complete'")
                    return json.dumps({"promoted": 7, "outcomes": []})
                return "{}"

            with mock.patch.object(DEPLOY, "validate_review", return_value=({"approved": True, "items": []}, {"summary": {}})), \
                 mock.patch.object(DEPLOY, "UserSystemd", FakeSystemd), \
                 mock.patch.object(DEPLOY, "run", side_effect=fake_run), \
                 mock.patch.object(DEPLOY, "health_check", side_effect=DEPLOY.DeploymentError("simulated health failure")), \
                 mock.patch.object(DEPLOY.Path, "home", return_value=home):
                with self.assertRaisesRegex(DEPLOY.DeploymentError, "rolled_back"):
                    DEPLOY.deploy(staging, production)
            self.assertEqual(DEPLOY.protected_state(production), before)
            self.assertEqual((production / "web-ui/server.mjs").read_text(), "old-web-code")
            self.assertEqual(json.loads((production / "analysis-worker.json").read_text()), original_worker)
            with sqlite3.connect(production / "collections.sqlite") as db:
                self.assertEqual(db.execute("SELECT analysis_status FROM items").fetchone()[0], "pending")
            self.assertFalse((production / "media-v1/promote-seven.mjs").exists())
            self.assertFalse((production / "forms-2.0-source.zip").exists())
            self.assertEqual({entry[1] for entry in calls if entry[0] == "restore"}, set(DEPLOY.TIMERS))


if __name__ == "__main__":
    unittest.main()
