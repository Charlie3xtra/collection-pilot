#!/usr/bin/env python3
"""Deploy reviewed code and seven machine results without replacing the user's DB.

This file is an operator tool. Merely creating or importing it performs no work.
Run --check-only first. Actual deployment uses a user systemd session and an
online SQLite backup; failures restore code, configurations, seven material sets
and the original database, then restore the pre-existing timer states.
"""
import argparse
from contextlib import contextmanager, closing
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import time
import urllib.request
import uuid
import zipfile

CODE_TREES = ("bridge-v1", "media-v1", "web-ui")
ROOT_CODE = ("sync-bilibili.cjs", "sync-douyin.cjs", "sync-coolapk.cjs",
             "coolapk-public.cjs", "coolapk-enrich.cjs", "package.json",
             "package-lock.json", "README.md", "deploy-reviewed.py")
SUFFIXES = {".mjs", ".js", ".cjs", ".json", ".md", ".py", ".sh",
            ".service", ".timer", ".html", ".css", ".svg", ".txt"}
TIMERS = ("collection-sync.timer", "collection-analysis.timer")
WORKERS = ("collection-sync.service", "collection-analysis.service")
WEB = "collection-forms.service"
CONFIGS = ("pipeline-config.json", "analysis-worker.json", "agent-models.json")
ARCHIVES = ("forms-1.1-source.zip", "forms-2.0-source.zip")
# Existing public client-signing implementation assets, never platform sessions.
ARCHIVE_STATIC = ("vendor/coolapk/LICENSE", "vendor/coolapk/auth_blob.b64")
EXPECTED_IDS = {"douyin:aweme:7701471452412100426", "bilibili:2:117489165928025",
                "bilibili:2:114476615532723", "douyin:aweme:7698328092175876465",
                "douyin:aweme:7700946223242946553", "coolapk:feed:69823708",
                "bilibili:2:117392093022107"}
MATERIAL_FILE = re.compile(r"(?:manifest\.json|research\.json|material-access\.jsonl|frame-\d{2}\.jpg)\Z")


class DeploymentError(RuntimeError):
    pass


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read_json(file):
    return json.loads(Path(file).read_text(encoding="utf-8"))


def within(path, root):
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def safe_path(root, relative):
    """Reject traversal and every symlink component of an operated path."""
    root = Path(root).resolve(strict=True)
    relative = Path(relative)
    if relative.is_absolute() or ".." in relative.parts:
        raise DeploymentError("Unsafe relative path: " + str(relative))
    target = root / relative
    for part in (target, *target.parents):
        if part == root:
            break
        if part.is_symlink():
            raise DeploymentError("Symlink in operated path: " + str(part))
    if not within(target.resolve(strict=False), root):
        raise DeploymentError("Path escapes root: " + str(relative))
    return target


def safe_file(root, relative, missing=False):
    target = safe_path(root, relative)
    if target.exists() and not target.is_file():
        raise DeploymentError("Expected a regular file: " + str(relative))
    if not missing and not target.is_file():
        raise DeploymentError("Missing file: " + str(target))
    return target


def safe_directory(root, relative, missing=False):
    target = safe_path(root, relative)
    if target.exists() and not target.is_dir():
        raise DeploymentError("Expected a directory: " + str(relative))
    if not missing and not target.is_dir():
        raise DeploymentError("Missing directory: " + str(relative))
    return target


def inventory(root):
    """Only code paths; never traverse linked dependencies, vendor or data."""
    root = Path(root)
    files = []
    for tree in CODE_TREES:
        base = root / tree
        if not base.is_dir() or base.is_symlink():
            raise DeploymentError("Missing or symlinked code directory: " + str(base))
        for folder, dirs, names in os.walk(base, followlinks=False):
            dirs[:] = [n for n in dirs if n not in {"node_modules", "data", "__pycache__", ".git"}
                       and not (Path(folder) / n).is_symlink()]
            for name in names:
                file = Path(folder) / name
                if file.is_symlink() or file.suffix not in SUFFIXES:
                    continue
                relative = file.relative_to(root)
                safe_file(root, relative)
                files.append(str(relative))
    for name in ROOT_CODE:
        if (root / name).exists():
            safe_file(root, name)
            files.append(name)
    return sorted(set(files))


def run(argv, cwd=None, timeout=120):
    result = subprocess.run(list(map(str, argv)), cwd=cwd, text=True,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if result.returncode:
        # Do not print executor environment, account or authentication diagnostics.
        raise DeploymentError("Command failed (exit %d): %s" %
                              (result.returncode, " ".join(map(str, argv[:4]))))
    return result.stdout


@contextmanager
def db_open(root, readonly=True):
    file = safe_file(root, "collections.sqlite")
    connection = sqlite3.connect(file.as_uri() + ("?mode=ro" if readonly else "?mode=rw"), uri=True)
    connection.execute("PRAGMA busy_timeout=10000")
    try:
        yield connection
    finally:
        connection.close()


def no_leases(root):
    with db_open(root) as db:
        count = db.execute("SELECT count(*) FROM bridge_jobs WHERE state='leased'").fetchone()[0]
    if count:
        raise DeploymentError("Active leases remain in " + str(root))


def protected_state(root):
    with db_open(root) as db:
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        columns = [row[1] for row in db.execute("PRAGMA table_info(items)") if row[1] != "analysis_status"]
        quoted = ",".join('"' + c.replace('"', '""') + '"' for c in columns)
        items = db.execute("SELECT " + quoted + " FROM items ORDER BY key").fetchall()
        personal = db.execute("SELECT * FROM web_item_state ORDER BY item_key").fetchall() if "web_item_state" in tables else []
        sessions = db.execute("SELECT * FROM web_sessions ORDER BY token_hash").fetchall() if "web_sessions" in tables else []
    def stable(rows):
        return digest(json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode())
    auth = {}
    for name in ("web-auth.json", "web-access.txt"):
        if (Path(root) / name).exists():
            auth[name] = digest(safe_file(root, name).read_bytes())
    return {"item_count": len(items), "items_except_analysis_status": stable(items),
            "personal_state": stable(personal), "sessions": stable(sessions), "auth": auth}


def validate_review(staging, node="/usr/bin/node"):
    ids = read_json(safe_file(staging, "validation-items.json"))
    if len(ids) != 7 or set(ids) != EXPECTED_IDS:
        raise DeploymentError("Validation must nominate the exact seven real samples")
    review = read_json(safe_file(staging, "seven-release-review.json"))
    items = review.get("items", [])
    if review.get("approved") is not True or len(items) != 7 or {x.get("item_id") for x in items} != EXPECTED_IDS:
        raise DeploymentError("Root review approval and seven distinct reviewed hashes are required")
    with db_open(staging) as db:
        for item in items:
            row = db.execute("SELECT r.result_json FROM bridge_results r JOIN bridge_jobs j ON j.id=r.job_id WHERE j.item_key=? ORDER BY r.submitted_at DESC LIMIT 1", (item["item_id"],)).fetchone()
            if not row or digest(row[0].encode()) != item.get("result_sha256"):
                raise DeploymentError("Reviewed machine result changed: " + item["item_id"])
    # Re-run current read-only checks, never trust an old report file.
    report = json.loads(run([node, safe_file(staging, "media-v1/release-check.mjs"), "--root", staging], cwd=staging))
    if report.get("automated_ready") is not True or report.get("suite_valid") is not True or report.get("case_count") != 7 or {c.get("item_id") for c in report.get("cases", [])} != EXPECTED_IDS or any(c.get("blocking") for c in report.get("cases", [])):
        raise DeploymentError("Current seven-item release check has blocking findings")
    no_leases(staging)
    return review, report


class UserSystemd:
    def call(self, *args, check=True):
        value = subprocess.run(["systemctl", "--user", *args], text=True,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90)
        if check and value.returncode:
            raise DeploymentError("systemd operation failed: " + " ".join(args[:2]))
        return value.stdout.strip()

    def state(self, unit):
        return {"enabled": self.call("is-enabled", unit, check=False),
                "active": self.call("is-active", unit, check=False)}

    def restore_timer(self, unit, state):
        current = self.call("is-enabled", unit, check=False)
        desired = state["enabled"]
        if current != desired:
            if desired == "enabled":
                self.call("enable", unit)
            elif desired == "enabled-runtime":
                self.call("enable", "--runtime", unit)
            elif desired == "disabled":
                self.call("disable", unit)
            else:
                raise DeploymentError("Unexpected timer enablement changed: " + unit)
        self.call("start" if state["active"] == "active" else "stop", unit)


def atomic_bytes(file, data, mode=0o600):
    file = Path(file)
    file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = file.with_name(file.name + ".deploy-" + uuid.uuid4().hex)
    try:
        with open(temporary, "xb") as stream:
            os.chmod(temporary, mode)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, file)
    finally:
        if temporary.exists():
            temporary.unlink()


def backup_file(root, relative, backup, records):
    file = safe_file(root, relative, missing=True)
    exists = file.is_file()
    entry = {"relative": str(relative), "existed": exists}
    if exists:
        destination = backup / "files" / relative
        destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        shutil.copy2(file, destination)
        entry["sha256"] = digest(file.read_bytes())
    records.append(entry)


def restore_files(root, backup, records):
    for entry in reversed(records):
        file = safe_file(root, entry["relative"], missing=True)
        if entry["existed"]:
            saved = backup / "files" / entry["relative"]
            atomic_bytes(file, saved.read_bytes(), stat.S_IMODE(saved.stat().st_mode))
        elif file.exists():
            file.unlink()  # Only an explicitly recorded file created by this deployment.


def sqlite_backup(root, destination):
    with db_open(root) as source, closing(sqlite3.connect(destination)) as target:
        source.backup(target)


def sqlite_restore(root, snapshot):
    with closing(sqlite3.connect(snapshot)) as source, db_open(root, readonly=False) as target:
        source.backup(target)


def health_check():
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen("http://127.0.0.1:8787/health", timeout=3) as response:
                value = json.load(response)
            if value.get("status") == "ok" and value.get("version") == "2.0.0":
                return value
        except Exception:
            pass
        time.sleep(0.5)
    raise DeploymentError("New web service did not become healthy on 127.0.0.1:8787")


def deploy(staging, production, check_only=False, node="/usr/bin/node"):
    staging, production = Path(staging).resolve(strict=True), Path(production).resolve(strict=True)
    if staging == production or within(production, staging):
        raise DeploymentError("Distinct staging/production roots required; production cannot be inside staging")
    review, report = validate_review(staging, node)
    no_leases(production)
    files = inventory(staging)
    hashes = {name: digest(safe_file(staging, name).read_bytes()) for name in files}
    material_hashes, stage_material_bytes = {}, 0
    backup_bytes = safe_file(production, "collections.sqlite").stat().st_size
    for name in files:
        destination = safe_file(production, name, missing=True)
        if destination.exists():
            backup_bytes += destination.stat().st_size
    for name in (*CONFIGS, *ARCHIVES, "material-access.jsonl", "seven-release-review.json"):
        destination = safe_file(production, name, missing=True)
        if destination.exists():
            backup_bytes += destination.stat().st_size
    for item_id in EXPECTED_IDS:
        relative = Path("materials") / digest(item_id.encode())[:32]
        for root in (staging, production):
            directory = safe_directory(root, relative, missing=True)
            if directory.exists():
                for file in directory.iterdir():
                    if MATERIAL_FILE.fullmatch(file.name):
                        safe_file(root, file.relative_to(root))
                        if root == staging:
                            material_hashes[str(file.relative_to(staging))] = digest(file.read_bytes())
                            stage_material_bytes += file.stat().st_size
                        else:
                            backup_bytes += file.stat().st_size
    required_space = backup_bytes + stage_material_bytes + 2 * sum(safe_file(staging, name).stat().st_size for name in files) + 64 * 1024 * 1024
    if shutil.disk_usage(production).free < required_space:
        raise DeploymentError("Insufficient free space for the online backup and source archives")
    worker = read_json(safe_file(production, "analysis-worker.json"))
    pipeline = read_json(safe_file(production, "pipeline-config.json"))
    models = read_json(safe_file(production, "agent-models.json")) if (production / "agent-models.json").exists() else {}
    google_models = [m for m in models.get("models", []) if isinstance(m, str) and m.lower().startswith("gemini-")]
    if not google_models:
        google_models = ["gemini-3.8-flash-medium", "gemini-3.8-flash-low"]
    argv = worker.get("argv", [])
    if "--model" in argv and not argv[argv.index("--model") + 1].lower().startswith("gemini-"):
        raise DeploymentError("Production worker explicitly selects a non-Google model")
    caps = {"batch_size": pipeline.get("batch_size", 2), "concurrency": pipeline.get("concurrency", 1), "daily_limit": pipeline.get("daily_limit", 24)}
    if not all(isinstance(v, int) and v >= 1 for v in caps.values()):
        raise DeploymentError("Invalid existing pipeline limits")
    if not safe_file(production, "agent-compatibility/mcp-dispatch.mjs").is_file():
        raise DeploymentError("Production root-aware MCP dispatcher is required")
    if check_only:
        return {"state": "preflight_passed", "code_files": len(files), "samples": 7,
                "preserved_limits": caps, "automatic_checks": report["summary"], "required_free_bytes": required_space, "mutated": False}

    import fcntl
    lock = open(safe_file(production, ".reviewed-deployment.lock", missing=True), "a+")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        lock.close()
        raise DeploymentError("Another reviewed deployment is running")
    systemd = UserSystemd()
    states = {unit: systemd.state(unit) for unit in (*TIMERS, *WORKERS, WEB)}
    if states[WEB]["active"] not in {"active", "inactive", "failed"}:
        raise DeploymentError("Web service is changing state; retry once it settles")
    for unit in (WEB, *WORKERS):
        command = systemd.call("show", unit, "-p", "ExecStart", "--value")
        if str(production) not in command:
            raise DeploymentError("Existing unit does not point at the requested production root: " + unit)
    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid.uuid4().hex[:6]
    safe_directory(production, "backups", missing=True)
    backup = production / "backups" / ("before-answer-v2-" + stamp)
    backup.mkdir(parents=True, mode=0o700)
    records, protected, database_backed_up = [], None, False
    dropin = Path.home() / ".config/systemd/user/collection-analysis.service.d/40-answer-first-runtime.conf"
    if dropin.is_symlink() or any(p.is_symlink() for p in dropin.parents if p != Path.home()):
        raise DeploymentError("Unsafe systemd drop-in path")
    dropin_previous = dropin.read_bytes() if dropin.exists() else None
    (backup / "systemd").mkdir(mode=0o700)
    if dropin_previous is not None:
        (backup / "systemd" / dropin.name).write_bytes(dropin_previous)
    metadata = {"created_at": stamp, "from": str(staging), "to": str(production), "units": states,
                "preserved_limits": caps, "source_code_sha256": hashes, "source_material_sha256": material_hashes, "dropin_existed": dropin_previous is not None, "files": records}
    try:
        for unit in TIMERS:
            systemd.call("stop", unit)
        # The lease guard forbids interrupting a model task. Idle preflight/media
        # preparation and sync units can now be stopped without concurrent DB writes.
        no_leases(production)
        for unit in (*WORKERS, WEB):
            systemd.call("stop", unit)
        no_leases(production)
        protected = protected_state(production)
        sqlite_backup(production, backup / "collections.sqlite")
        database_backed_up = True
        for name in sorted(set(files) | set(CONFIGS) | set(ARCHIVES) | {"material-access.jsonl", "seven-release-review.json"}):
            backup_file(production, name, backup, records)
        # Snapshot every existing file in just the seven affected material dirs.
        for item_id in EXPECTED_IDS:
            relative = Path("materials") / digest(item_id.encode())[:32]
            directory = safe_directory(production, relative, missing=True)
            if directory.exists():
                for file in directory.iterdir():
                    if MATERIAL_FILE.fullmatch(file.name):
                        safe_file(production, file.relative_to(production))
                        backup_file(production, file.relative_to(production), backup, records)
            stage_material = safe_directory(staging, relative, missing=True)
            if stage_material.exists():
                for file in stage_material.iterdir():
                    if MATERIAL_FILE.fullmatch(file.name):
                        safe_file(staging, file.relative_to(staging))
                        target = file.relative_to(staging)
                        if not any(x["relative"] == str(target) for x in records):
                            backup_file(production, target, backup, records)
        metadata["protected"] = protected
        atomic_bytes(backup / "deployment.json", json.dumps(metadata, ensure_ascii=False, indent=2).encode())
        for name in files:
            source = safe_file(staging, name)
            data = source.read_bytes()
            if digest(data) != hashes[name]:
                raise DeploymentError("Staging code changed after preflight: " + name)
            destination = safe_file(production, name, missing=True)
            mode = stat.S_IMODE(destination.stat().st_mode) if destination.exists() else stat.S_IMODE(source.stat().st_mode)
            atomic_bytes(destination, data, mode)
        worker.update(research=True, resume_candidate=False)
        models["models"] = google_models
        pipeline.update(caps)
        for name, value in (("analysis-worker.json", worker), ("agent-models.json", models), ("pipeline-config.json", pipeline)):
            atomic_bytes(production / name, (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode())
        atomic_bytes(dropin, b"[Service]\nEnvironment=NODE_USE_ENV_PROXY=1\n")
        systemd.call("daemon-reload")
        # Additive migrations and explicit baseline-only seeding. This does not
        # create history jobs or revisions just because the software changed.
        baseline = "import{Bridge}from'./bridge-v1/bridge.mjs';const b=new Bridge('.');try{console.log(JSON.stringify(b.seed({baseline_only:true})));}finally{b.close()}"
        run([node, "--input-type=module", "-e", baseline], cwd=production)
        # The promoter must independently honor the same review gate. Validate
        # again immediately before importing machine output.
        validate_review(staging, node)
        for name, expected in material_hashes.items():
            if digest(safe_file(staging, name).read_bytes()) != expected:
                raise DeploymentError("Staging evidence changed after preflight: " + name)
        no_leases(production)
        promoted = json.loads(run([node, production / "media-v1/promote-seven.mjs", "--from", staging, "--to", production], cwd=production))
        if promoted.get("promoted") != 7:
            raise DeploymentError("Promotion did not report all seven reviewed results")
        atomic_bytes(production / "seven-release-review.json", (json.dumps(review, ensure_ascii=False, indent=2) + "\n").encode())
        if protected_state(production) != protected:
            raise DeploymentError("Collection rows, personal state, sessions or access credentials changed unexpectedly")
        archive = production / ARCHIVES[1]
        temporary_archive = archive.with_name(archive.name + ".deploy-" + uuid.uuid4().hex)
        with zipfile.ZipFile(temporary_archive, "x", zipfile.ZIP_DEFLATED) as bundle:
            for name in files:
                bundle.write(safe_file(production, name), name)
            for name in ARCHIVE_STATIC:
                if (production / name).exists():
                    bundle.write(safe_file(production, name), name)
        os.chmod(temporary_archive, 0o600)
        os.replace(temporary_archive, archive)
        atomic_bytes(production / ARCHIVES[0], archive.read_bytes())
        systemd.call("start", WEB)
        healthy = health_check()
        if protected_state(production) != protected:
            raise DeploymentError("Protected state changed during web restart")
        metadata.update(state="success", promoted=promoted, health=healthy, finished_at=dt.datetime.now(dt.timezone.utc).isoformat())
        atomic_bytes(backup / "deployment.json", json.dumps(metadata, ensure_ascii=False, indent=2).encode())
        for unit in TIMERS:
            systemd.restore_timer(unit, states[unit])
        return {"state": "deployed", "backup": str(backup), "promoted": promoted,
                "health": healthy, "preserved_limits": caps, "protected_state_unchanged": True}
    except Exception as error:
        rollback_errors = []
        for unit in (*TIMERS, *WORKERS, WEB):
            try:
                systemd.call("stop", unit)
            except Exception as failure:
                rollback_errors.append(str(failure))
        try:
            restore_files(production, backup, records)
            if database_backed_up:
                sqlite_restore(production, backup / "collections.sqlite")
            if dropin_previous is None:
                if dropin.exists():
                    dropin.unlink()
            else:
                atomic_bytes(dropin, dropin_previous)
            systemd.call("daemon-reload")
            if states[WEB]["active"] == "active":
                systemd.call("start", WEB)
        except Exception as failure:
            rollback_errors.append(str(failure))
        for unit in TIMERS:
            try:
                systemd.restore_timer(unit, states[unit])
            except Exception as failure:
                rollback_errors.append(str(failure))
        metadata.update(state="rolled_back" if not rollback_errors else "rollback_attention_required",
                        error=str(error), rollback_errors=rollback_errors)
        atomic_bytes(backup / "deployment.json", json.dumps(metadata, ensure_ascii=False, indent=2).encode())
        raise DeploymentError("Deployment failed; %s. Backup: %s" % (metadata["state"], backup)) from error
    finally:
        lock.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from", dest="staging", required=True)
    parser.add_argument("--to", dest="production", required=True)
    parser.add_argument("--check-only", action="store_true")
    parser.add_argument("--node", default="/usr/bin/node")
    args = parser.parse_args()
    try:
        print(json.dumps(deploy(args.staging, args.production, args.check_only, args.node), ensure_ascii=False, indent=2))
    except Exception as error:
        print(json.dumps({"state": "failed", "error": str(error)}, ensure_ascii=False), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
