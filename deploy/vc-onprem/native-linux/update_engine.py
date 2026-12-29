#!/usr/bin/env python3
"""QS-VC Air-Gapped Intranet Update, Security Patch & Desktop Feed Engine.

Python 3.9+ compatible (Rocky/RHEL 9, Ubuntu 24.04). Uses only stdlib + OpenSSL 3.5+
to verify dual post-quantum signatures (Ed25519 + ML-DSA-65) over full server
releases, incremental security/feature patches, and Intranet desktop client bundles.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

SCHEMA_VERSION = 1
VM_IMAGE_SUFFIXES = {".vhd", ".vhdx", ".vmdk", ".qcow", ".qcow2", ".ova", ".ovf", ".iso"}
FORBIDDEN_SUFFIXES = {".key", ".pem", ".p12", ".pfx", ".jks"}
FORBIDDEN_BASENAMES = {".env", "service.env", "qsvc.env", "admin.password"}
ALLOWED_KEY_PREFIXES = ("services/", "frontend/web/", "shared/", "db/", "trial/", "native-linux/", "operator/", "installer/", "onprem-docs/", "bin/", "packages/", "VERSION", "TARGET", "CHANGELOG.md")
METADATA_FILES = {"update.json", "update.ed25519.sig", "update.ml-dsa-65.sig"}
DESKTOP_META_FILES = {"desktop-manifest.json", "desktop-manifest.ed25519.sig", "desktop-manifest.ml-dsa-65.sig"}
ALL_SERVICE_UNITS = (
    "qsvc-native-trial",
    "qsvc-native-sfu",
    "qsvc-native-signaling",
    "qsvc-native-auth",
    "qsvc-native-meeting",
    "qsvc-native-recording",
    "qsvc-native-web",
)
VALID_SEVERITIES = ("critical", "high", "moderate", "low", "feature")
VERSION_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9.]+))?$")
SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")
SHA256_RE = re.compile(r"^[a-f0-9]{64}$")

DEFAULT_PATHS = {
    "prefix": Path("/opt/qsvc-native"),
    "etc": Path("/etc/qsvc/native"),
    "state": Path("/var/lib/qsvc-native"),
    "lock": Path("/run/qsvc-native-update.lock"),
    "qsvc_bin": Path("/usr/local/sbin/qsvc-native"),
}


class UpdateError(RuntimeError):
    """Raised when verification, policy, or apply checks fail closed."""


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def parse_semver(value: str) -> Tuple[int, int, int, Tuple[Any, ...]]:
    match = VERSION_RE.match((value or "").strip())
    if not match:
        raise UpdateError(f"Invalid semantic version: {value!r}")
    major, minor, patch = int(match.group(1)), int(match.group(2)), int(match.group(3))
    pre_raw = match.group(4)
    if not pre_raw:
        return (major, minor, patch, (1,))
    parts: List[Any] = []
    for token in pre_raw.split("."):
        if token.isdigit():
            parts.append((0, int(token)))
        else:
            parts.append((1, token.lower()))
    return (major, minor, patch, (0, tuple(parts)))


def compare_semver(left: str, right: str) -> int:
    a = parse_semver(left)
    b = parse_semver(right)
    if a == b:
        return 0
    return -1 if a < b else 1


def is_safe_relative_path(raw: str) -> bool:
    if not raw or "\x00" in raw or "\\" in raw:
        return False
    p = PurePosixPath(raw)
    if p.is_absolute() or ".." in p.parts or "." in p.parts:
        return False
    if not p.parts:
        return False
    return True


def is_allowed_payload_path(rel_path: str) -> bool:
    if not is_safe_relative_path(rel_path):
        return False
    suffix = PurePosixPath(rel_path).suffix.lower()
    name = PurePosixPath(rel_path).name.lower()
    if suffix in VM_IMAGE_SUFFIXES:
        return False
    if name in FORBIDDEN_BASENAMES:
        return False
    # Never allow private keys in update payloads; only public .pem files under trial/.
    if suffix in FORBIDDEN_SUFFIXES:
        if suffix == ".pem" and rel_path.startswith("trial/license-public") and rel_path.endswith(".pem"):
            return True
        return False
    return any(rel_path == prefix or rel_path.startswith(prefix) for prefix in ALLOWED_KEY_PREFIXES)


def verify_dual_signature(
    data_path: Path,
    ed_sig: Path,
    ml_sig: Path,
    keys_dir: Path,
    openssl_bin: str,
) -> Dict[str, str]:
    ed_pub = keys_dir / "Ed25519.pub"
    ml_pub = keys_dir / "ML-DSA-65.pub"
    for item in (data_path, ed_sig, ml_sig, ed_pub, ml_pub):
        if not item.is_file() or item.is_symlink():
            raise UpdateError(f"Missing required verification file: {item.name}")

    ed_asn = subprocess.run(
        [openssl_bin, "asn1parse", "-in", str(ed_pub)],
        capture_output=True, text=True, timeout=15,
    )
    if ed_asn.returncode != 0 or not re.search(r"OBJECT\s*:ED25519\s*$", ed_asn.stdout, re.M):
        raise UpdateError("Pinned Ed25519.pub is invalid")

    ml_asn = subprocess.run(
        [openssl_bin, "asn1parse", "-in", str(ml_pub)],
        capture_output=True, text=True, timeout=15,
    )
    if ml_asn.returncode != 0 or not re.search(r"OBJECT\s*:(ML-DSA-65|id-ml-dsa-65)\s*$", ml_asn.stdout, re.M):
        raise UpdateError("Pinned ML-DSA-65.pub is invalid")

    for label, pub, sig in (("Ed25519", ed_pub, ed_sig), ("ML-DSA-65", ml_pub, ml_sig)):
        res = subprocess.run(
            [
                openssl_bin, "pkeyutl", "-verify",
                "-pubin", "-inkey", str(pub),
                "-rawin", "-in", str(data_path),
                "-sigfile", str(sig),
            ],
            capture_output=True, text=True, timeout=20,
        )
        if res.returncode != 0:
            raise UpdateError(f"{label} signature verification failed")

    return {
        "ed25519PubSha256": sha256_file(ed_pub),
        "mlDsa65PubSha256": sha256_file(ml_pub),
    }


def read_key_fingerprints(keys_dir: Path) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for key_name, field in (("Ed25519.pub", "ed25519PubSha256"), ("ML-DSA-65.pub", "mlDsa65PubSha256")):
        path = keys_dir / key_name
        if path.is_file() and not path.is_symlink():
            out[field] = sha256_file(path)
    return out


def safe_extract_tar(archive_path: Path, dest_dir: Path) -> List[str]:
    extracted: List[str] = []
    seen = set()
    dest_resolved = dest_dir.resolve()
    with tarfile.open(str(archive_path), "r:*") as tf:
        for member in tf.getmembers():
            raw_name = member.name.lstrip("./") if member.name.startswith("./") else member.name
            if not raw_name or raw_name == ".":
                continue
            p = PurePosixPath(raw_name)
            if p.is_absolute() or ".." in p.parts or raw_name in seen:
                raise UpdateError(f"Unsafe archive entry: {member.name}")
            if not (member.isdir() or member.isfile()):
                raise UpdateError(f"Forbidden non-regular archive entry: {member.name}")
            seen.add(raw_name)
            target = (dest_dir / Path(*p.parts)).resolve()
            if not str(target).startswith(str(dest_resolved) + os.sep) and target != dest_resolved:
                raise UpdateError(f"Archive path escapes destination: {member.name}")
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True, mode=0o755)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                src = tf.extractfile(member)
                if src is None:
                    raise UpdateError(f"Could not read archive entry: {member.name}")
                with src, target.open("xb") as out:
                    shutil.copyfileobj(src, out)
                target.chmod(0o755 if member.mode & 0o111 else 0o644)
                extracted.append(p.as_posix())
    return extracted


def verify_directory_hashes(root: Path, expected: Dict[str, str], ignore: Iterable[str] = ()) -> None:
    ignored = set(ignore)
    actual: Dict[str, str] = {}
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise UpdateError(f"Symlink detected in staged payload: {path}")
        if path.is_dir():
            continue
        rel = path.relative_to(root).as_posix()
        if rel in ignored:
            continue
        if not path.is_file():
            raise UpdateError(f"Non-regular file detected in payload: {rel}")
        actual[rel] = sha256_file(path)
    if actual != expected:
        missing = sorted(set(expected) - set(actual))
        extra = sorted(set(actual) - set(expected))
        changed = sorted(k for k in set(expected) & set(actual) if expected[k] != actual[k])
        raise UpdateError(
            f"Payload checksum mismatch (missing={missing[:5]}, extra={extra[:5]}, changed={changed[:5]})"
        )


def read_json_safe(path: Path, default: Any = None) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def write_json_atomic(path: Path, data: Any, mode: int = 0o644) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(data, stream, indent=2, sort_keys=True)
            stream.write("\n")
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def append_audit(audit_log: Path, entry: Dict[str, Any]) -> None:
    audit_log.parent.mkdir(parents=True, exist_ok=True)
    record = {"timestamp": now_iso(), **entry}
    line = json.dumps(record, sort_keys=True) + "\n"
    fd = os.open(str(audit_log), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o640)
    with os.fdopen(fd, "a", encoding="utf-8") as stream:
        stream.write(line)


def read_recent_audit(audit_log: Path, limit: int = 20) -> List[Dict[str, Any]]:
    if not audit_log.is_file():
        return []
    lines = audit_log.read_text(encoding="utf-8", errors="replace").splitlines()
    out: List[Dict[str, Any]] = []
    for raw in reversed(lines[-limit:]):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                out.append(parsed)
        except ValueError:
            continue
    return out


def infer_restart_units(changed_paths: Sequence[str], bundle_type: str = "patch") -> List[str]:
    if bundle_type == "full":
        return list(ALL_SERVICE_UNITS)
    units = set()
    for rel in changed_paths:
        if rel.startswith(("shared/", "node_modules/", "db/migrations/")):
            units.update(("qsvc-native-sfu", "qsvc-native-signaling", "qsvc-native-auth", "qsvc-native-meeting", "qsvc-native-recording"))
        elif rel.startswith("services/auth/"):
            units.add("qsvc-native-auth")
        elif rel.startswith("services/meeting/"):
            units.add("qsvc-native-meeting")
        elif rel.startswith("services/signaling/"):
            units.add("qsvc-native-signaling")
        elif rel.startswith("services/sfu/"):
            units.add("qsvc-native-sfu")
        elif rel.startswith("services/recording/"):
            units.add("qsvc-native-recording")
        elif rel.startswith("trial/"):
            units.update(("qsvc-native-trial", "qsvc-native-sfu", "qsvc-native-signaling"))
        elif rel.startswith("bin/node"):
            units.update(ALL_SERVICE_UNITS)
    return [u for u in ALL_SERVICE_UNITS if u in units]


def validate_patch_manifest(manifest: Dict[str, Any], current_version: Optional[str], current_target: Optional[str], applied_patch_ids: Iterable[str], force_reapply: bool = False) -> None:
    if manifest.get("schema") != SCHEMA_VERSION:
        raise UpdateError("Unsupported update manifest schema")
    bundle_type = manifest.get("bundleType")
    if bundle_type not in ("full", "patch"):
        raise UpdateError(f"Unsupported server bundleType: {bundle_type!r}")
    version = str(manifest.get("version") or "")
    parse_semver(version)
    target = str(manifest.get("target") or "")
    if target not in ("el9-x86_64", "ubuntu24.04-x86_64"):
        raise UpdateError(f"Unsupported bundle target: {target!r}")
    if current_target and target != current_target:
        raise UpdateError(f"Target mismatch: bundle is {target}, server is {current_target}")

    severity = str(manifest.get("severity") or "feature").lower()
    if severity not in VALID_SEVERITIES:
        raise UpdateError(f"Invalid advisory severity: {severity!r}")

    patch_id = str(manifest.get("patchId") or "")
    if bundle_type == "patch":
        if not SAFE_ID_RE.match(patch_id):
            raise UpdateError(f"Invalid patchId: {patch_id!r}")
        if not force_reapply and patch_id in set(applied_patch_ids):
            raise UpdateError(f"Patch {patch_id} is already applied on this server")
        if current_version:
            base_versions = manifest.get("baseVersions")
            if isinstance(base_versions, list) and base_versions:
                if current_version not in base_versions:
                    raise UpdateError(f"Patch {patch_id} requires base version in {base_versions}, installed is {current_version}")
            else:
                min_v = manifest.get("minVersion")
                max_v = manifest.get("maxVersion")
                if min_v and compare_semver(current_version, str(min_v)) < 0:
                    raise UpdateError(f"Installed version {current_version} is older than minVersion {min_v}")
                if max_v and compare_semver(current_version, str(max_v)) > 0:
                    raise UpdateError(f"Installed version {current_version} is newer than maxVersion {max_v}")
    elif current_version and not force_reapply:
        if compare_semver(version, current_version) <= 0:
            raise UpdateError(f"Downgrade or duplicate blocked: bundle {version} <= installed {current_version}")

    files = manifest.get("files")
    if not isinstance(files, dict):
        raise UpdateError("Manifest files map is missing or invalid")
    for rel, digest in files.items():
        if not is_allowed_payload_path(rel):
            raise UpdateError(f"Forbidden path in update manifest: {rel}")
        if not isinstance(digest, str) or not SHA256_RE.match(digest):
            raise UpdateError(f"Invalid SHA-256 digest for {rel}")

    deleted = manifest.get("deletedFiles", [])
    if not isinstance(deleted, list):
        raise UpdateError("deletedFiles must be a list")
    for rel in deleted:
        if not is_allowed_payload_path(rel):
            raise UpdateError(f"Forbidden deletedFiles path: {rel}")

    units = manifest.get("requiresRestart", [])
    if not isinstance(units, list) or any(u not in ALL_SERVICE_UNITS for u in units):
        raise UpdateError("Invalid requiresRestart unit list")


def validate_desktop_manifest(manifest: Dict[str, Any], current_server_version: Optional[str]) -> None:
    if manifest.get("schema") != SCHEMA_VERSION or manifest.get("bundleType") != "desktop":
        raise UpdateError("Invalid desktop update manifest")
    version = str(manifest.get("version") or "")
    parse_semver(version)
    severity = str(manifest.get("severity") or "feature").lower()
    if severity not in VALID_SEVERITIES:
        raise UpdateError(f"Invalid desktop advisory severity: {severity!r}")
    min_server = manifest.get("minServerVersion")
    if min_server and current_server_version and compare_semver(current_server_version, str(min_server)) < 0:
        raise UpdateError(f"Desktop update {version} requires server >= {min_server} (installed: {current_server_version})")
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, list) or not artifacts:
        raise UpdateError("Desktop manifest contains no artifacts")
    seen_names = set()
    for art in artifacts:
        if not isinstance(art, dict):
            raise UpdateError("Invalid desktop artifact entry")
        filename = str(art.get("filename") or "")
        if not filename or "/" in filename or "\\" in filename or ".." in filename or filename in seen_names:
            raise UpdateError(f"Unsafe or duplicate desktop artifact filename: {filename!r}")
        if art.get("platform") not in ("win32", "darwin", "linux"):
            raise UpdateError(f"Unsupported desktop platform: {art.get('platform')!r}")
        if art.get("arch") not in ("x64", "arm64"):
            raise UpdateError(f"Unsupported desktop arch: {art.get('arch')!r}")
        if art.get("kind") not in ("installer", "portable"):
            raise UpdateError(f"Unsupported desktop artifact kind: {art.get('kind')!r}")
        if not isinstance(art.get("sha256"), str) or not SHA256_RE.match(art["sha256"]):
            raise UpdateError(f"Invalid SHA-256 for desktop artifact {filename}")
        size = art.get("size")
        if not isinstance(size, int) or size <= 0:
            raise UpdateError(f"Invalid size for desktop artifact {filename}")
        seen_names.add(filename)


def verify_and_unpack_server_bundle(
    bundle_path: Path,
    dest_dir: Path,
    keys_dir: Path,
    openssl_bin: str,
    current_version: Optional[str] = None,
    current_target: Optional[str] = None,
    applied_patch_ids: Iterable[str] = (),
    force_reapply: bool = False,
) -> Dict[str, Any]:
    if not bundle_path.is_file():
        raise UpdateError(f"Bundle not found: {bundle_path}")
    safe_extract_tar(bundle_path, dest_dir)
    manifest_path = dest_dir / "update.json"
    ed_sig = dest_dir / "update.ed25519.sig"
    ml_sig = dest_dir / "update.ml-dsa-65.sig"
    fingerprints = verify_dual_signature(manifest_path, ed_sig, ml_sig, keys_dir, openssl_bin)
    manifest = read_json_safe(manifest_path)
    if not isinstance(manifest, dict):
        raise UpdateError("Malformed update.json")
    validate_patch_manifest(manifest, current_version, current_target, applied_patch_ids, force_reapply=force_reapply)
    payload_dir = dest_dir / "payload"
    if not payload_dir.is_dir():
        raise UpdateError("Bundle missing payload directory")
    verify_directory_hashes(payload_dir, manifest["files"])
    return {
        "manifest": manifest,
        "payloadDir": payload_dir,
        "fingerprints": fingerprints,
        "bundleSha256": sha256_file(bundle_path),
    }


def verify_and_unpack_desktop_bundle(
    bundle_path: Path,
    dest_dir: Path,
    keys_dir: Path,
    openssl_bin: str,
    current_server_version: Optional[str] = None,
) -> Dict[str, Any]:
    if not bundle_path.is_file():
        raise UpdateError(f"Desktop bundle not found: {bundle_path}")
    safe_extract_tar(bundle_path, dest_dir)
    manifest_path = dest_dir / "desktop-manifest.json"
    ed_sig = dest_dir / "desktop-manifest.ed25519.sig"
    ml_sig = dest_dir / "desktop-manifest.ml-dsa-65.sig"
    fingerprints = verify_dual_signature(manifest_path, ed_sig, ml_sig, keys_dir, openssl_bin)
    manifest = read_json_safe(manifest_path)
    if not isinstance(manifest, dict):
        raise UpdateError("Malformed desktop-manifest.json")
    validate_desktop_manifest(manifest, current_server_version)
    for art in manifest["artifacts"]:
        fpath = dest_dir / art["filename"]
        if not fpath.is_file() or fpath.is_symlink():
            raise UpdateError(f"Missing desktop artifact file: {art['filename']}")
        if fpath.stat().st_size != art["size"]:
            raise UpdateError(f"Size mismatch for desktop artifact {art['filename']}")
        if sha256_file(fpath) != art["sha256"]:
            raise UpdateError(f"Checksum mismatch for desktop artifact {art['filename']}")
    return {
        "manifest": manifest,
        "manifestPath": manifest_path,
        "edSig": ed_sig,
        "mlSig": ml_sig,
        "fingerprints": fingerprints,
        "bundleSha256": sha256_file(bundle_path),
    }


def atomic_symlink_swap(link_path: Path, target_dir: Path) -> None:
    tmp_link = link_path.parent / f".{link_path.name}.swap.{os.getpid()}"
    try:
        if tmp_link.exists() or tmp_link.is_symlink():
            tmp_link.unlink()
        os.symlink(str(target_dir), str(tmp_link))
        os.replace(str(tmp_link), str(link_path))
    except Exception:
        if tmp_link.is_symlink():
            tmp_link.unlink()
        raise


def build_status_snapshot(prefix: Path, etc: Path, state: Path) -> Dict[str, Any]:
    current_link = prefix / "current"
    current_dir = current_link.resolve() if current_link.exists() else None
    version = (current_dir / "VERSION").read_text(encoding="utf-8").strip() if current_dir and (current_dir / "VERSION").is_file() else "unknown"
    target = (current_dir / "TARGET").read_text(encoding="utf-8").strip() if current_dir and (current_dir / "TARGET").is_file() else "unknown"
    airgap_cfg = read_json_safe(etc / "airgap.json", {}) or {}
    policy = read_json_safe(etc / "update-policy.json", {}) or {}
    installed = read_json_safe(etc / "installed-manifest.json", {}) or {}
    desktop_manifest = read_json_safe(prefix / "updates" / "desktop" / "desktop-manifest.json", None)
    audit = read_recent_audit(state / "audit" / "updates.jsonl", limit=15)
    releases_dir = prefix / "releases"
    available_releases = sorted(
        [p.name for p in releases_dir.iterdir() if p.is_dir() and not p.is_symlink()]
    ) if releases_dir.is_dir() else []
    previous_release = installed.get("previousRelease")
    if previous_release and previous_release not in available_releases:
        previous_release = None
    return {
        "schema": SCHEMA_VERSION,
        "generatedAt": now_iso(),
        "airgapMode": bool(airgap_cfg.get("airgapMode", False)),
        "outboundDisabled": bool(airgap_cfg.get("outboundDisabled", False)),
        "updateChannel": str(policy.get("channel") or "security"),
        "serverVersion": version,
        "target": target,
        "patchLevel": int(installed.get("patchLevel") or 0),
        "appliedPatches": installed.get("appliedPatches") or [],
        "currentRelease": current_dir.name if current_dir else None,
        "previousRelease": previous_release,
        "availableReleases": available_releases,
        "releaseKeys": read_key_fingerprints(etc / "release-keys"),
        "desktopFeed": {
            "version": desktop_manifest.get("version"),
            "releaseDate": desktop_manifest.get("releaseDate"),
            "severity": desktop_manifest.get("severity"),
            "advisoryId": desktop_manifest.get("advisoryId"),
            "cves": desktop_manifest.get("cves") or [],
            "minServerVersion": desktop_manifest.get("minServerVersion"),
            "releaseNotes": desktop_manifest.get("releaseNotes"),
            "artifacts": [
                {
                    "filename": a.get("filename"),
                    "platform": a.get("platform"),
                    "arch": a.get("arch"),
                    "kind": a.get("kind"),
                    "size": a.get("size"),
                    "sha256": a.get("sha256"),
                }
                for a in (desktop_manifest.get("artifacts") or [])
            ],
        } if isinstance(desktop_manifest, dict) else None,
        "recentHistory": [
            {
                "timestamp": e.get("timestamp"),
                "action": e.get("action"),
                "status": e.get("status"),
                "version": e.get("version"),
                "patchId": e.get("patchId"),
                "advisoryId": e.get("advisoryId"),
                "severity": e.get("severity"),
                "cves": e.get("cves") or [],
                "restartedUnits": e.get("restartedUnits") or [],
            }
            for e in audit
        ],
    }


def refresh_status_snapshot(prefix: Path, etc: Path, state: Path) -> Dict[str, Any]:
    snap = build_status_snapshot(prefix, etc, state)
    write_json_atomic(prefix / "updates" / "status.json", snap, mode=0o644)
    return snap


def apply_server_update(
    bundle_path: Path,
    *,
    prefix: Path = DEFAULT_PATHS["prefix"],
    etc: Path = DEFAULT_PATHS["etc"],
    state: Path = DEFAULT_PATHS["state"],
    lock_path: Path = DEFAULT_PATHS["lock"],
    keys_dir: Optional[Path] = None,
    openssl_bin: Optional[str] = None,
    dry_run: bool = False,
    apply_migrations: bool = False,
    db_backup_confirmed: bool = False,
    force_reapply: bool = False,
    restart_fn: Optional[Callable[[Sequence[str]], None]] = None,
    doctor_fn: Optional[Callable[[], bool]] = None,
    chown_root: bool = True,
) -> Dict[str, Any]:
    keys = keys_dir or (etc / "release-keys")
    current_link = prefix / "current"
    if not current_link.exists():
        raise UpdateError("No active QS-VC native installation found at /opt/qsvc-native/current")
    prev_release = current_link.resolve()
    ossl = openssl_bin or str(prev_release / "bin" / "openssl")
    current_version = (prev_release / "VERSION").read_text(encoding="utf-8").strip()
    current_target = (prev_release / "TARGET").read_text(encoding="utf-8").strip()
    installed_meta = read_json_safe(etc / "installed-manifest.json", {}) or {}
    applied_patches = installed_meta.get("appliedPatches") or []
    applied_ids = [p.get("patchId") for p in applied_patches if isinstance(p, dict) and p.get("patchId")]

    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("w") as lock_file:
        try:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise UpdateError("Another QS-VC update is already in progress") from exc

        with tempfile.TemporaryDirectory(prefix="qsvc-update-stage-") as tmp:
            verified = verify_and_unpack_server_bundle(
                bundle_path,
                Path(tmp),
                keys,
                ossl,
                current_version=current_version,
                current_target=current_target,
                applied_patch_ids=applied_ids,
                force_reapply=force_reapply,
            )
            manifest = verified["manifest"]
            payload_dir: Path = verified["payloadDir"]
            bundle_type = manifest["bundleType"]
            new_version = str(manifest["version"])
            patch_id = manifest.get("patchId")
            next_patch_level = int(installed_meta.get("patchLevel") or 0) + (1 if bundle_type == "patch" else 0)
            release_dir_name = f"{new_version}-{patch_id}" if bundle_type == "patch" and patch_id else new_version
            next_release = prefix / "releases" / release_dir_name
            units_to_restart = manifest.get("requiresRestart") or infer_restart_units(
                list(manifest["files"].keys()) + list(manifest.get("deletedFiles") or []),
                bundle_type=bundle_type,
            )
            requires_migration = bool(manifest.get("requiresDbMigration", False))

            if dry_run:
                return {
                    "dryRun": True,
                    "verified": True,
                    "bundleType": bundle_type,
                    "currentVersion": current_version,
                    "newVersion": new_version,
                    "patchId": patch_id,
                    "severity": manifest.get("severity"),
                    "advisoryId": manifest.get("advisoryId"),
                    "cves": manifest.get("cves") or [],
                    "requiresDbMigration": requires_migration,
                    "requiresRestart": units_to_restart,
                    "fileCount": len(manifest["files"]),
                    "deletedCount": len(manifest.get("deletedFiles") or []),
                    "bundleSha256": verified["bundleSha256"],
                    "fingerprints": verified["fingerprints"],
                }

            if requires_migration and not apply_migrations:
                raise UpdateError("This update includes database migrations. Take a backup and re-run with --apply-migrations.")
            if requires_migration and not db_backup_confirmed:
                raise UpdateError("Confirm database backup before applying migrations with --db-backup-confirmed.")
            if next_release.exists():
                if not force_reapply:
                    raise UpdateError(f"Release directory already exists: {next_release}")
                shutil.rmtree(next_release)

            # Build next immutable release directory.
            if bundle_type == "patch":
                shutil.copytree(str(prev_release), str(next_release), symlinks=False)
                for rel_del in manifest.get("deletedFiles") or []:
                    target_del = (next_release / rel_del).resolve()
                    if str(target_del).startswith(str(next_release.resolve()) + os.sep) and target_del.is_file():
                        target_del.unlink()
            else:
                next_release.mkdir(parents=True, exist_ok=False)

            for rel in manifest["files"]:
                src = payload_dir / rel
                dst = next_release / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(str(src), str(dst))
                mode = src.stat().st_mode
                dst.chmod(0o755 if mode & 0o111 else 0o644)

            if "postApplySha256" in manifest and isinstance(manifest["postApplySha256"], dict):
                verify_directory_hashes(next_release, manifest["postApplySha256"])

            # Harden permissions on the staged release tree.
            if chown_root and os.geteuid() == 0:
                subprocess.run(["chown", "-R", "root:root", str(next_release)], check=True)
            for bin_file in (next_release / "bin").glob("*"):
                if bin_file.is_file():
                    bin_file.chmod(0o755)

            # Offline-only OS package updates if bundled inside packages/.
            pkg_dir = next_release / "packages"
            if manifest.get("installPackages") and pkg_dir.is_dir():
                if current_target.startswith("el9"):
                    rpms = sorted(str(p) for p in pkg_dir.glob("*.rpm"))
                    if rpms:
                        subprocess.run(["dnf", "--disablerepo=*", "install", "-y", *rpms], check=True)
                else:
                    debs = sorted(str(p) for p in pkg_dir.glob("*.deb"))
                    if debs:
                        subprocess.run(["apt-get", "--no-download", "-y", "install", *debs], check=True)

            # Run migrations only when explicitly authorized.
            if requires_migration and apply_migrations:
                env = os.environ.copy()
                node_bin = next_release / "bin" / "node"
                migrate_js = next_release / "db" / "migrate.js"
                if not node_bin.is_file() or not migrate_js.is_file():
                    raise UpdateError("Release missing Node runtime or db/migrate.js")
                subprocess.run([str(node_bin), str(migrate_js)], env=env, check=True, timeout=300)

            # Atomic cutover + health check + automatic rollback.
            atomic_symlink_swap(current_link, next_release)

            def default_restart(units: Sequence[str]) -> None:
                if units:
                    subprocess.run(["systemctl", "restart", *units], check=True, timeout=120)

            def default_doctor() -> bool:
                res = subprocess.run([str(DEFAULT_PATHS["qsvc_bin"]), "doctor"], timeout=120)
                return res.returncode == 0

            do_restart = restart_fn or default_restart
            do_doctor = doctor_fn or default_doctor
            healthy = False
            try:
                do_restart(units_to_restart)
                healthy = bool(do_doctor())
            except Exception:
                healthy = False

            audit_log = state / "audit" / "updates.jsonl"
            if not healthy:
                atomic_symlink_swap(current_link, prev_release)
                try:
                    do_restart(units_to_restart)
                except Exception:
                    pass
                append_audit(audit_log, {
                    "action": f"apply-{bundle_type}",
                    "status": "ROLLED_BACK",
                    "version": new_version,
                    "fromVersion": current_version,
                    "patchId": patch_id,
                    "advisoryId": manifest.get("advisoryId"),
                    "severity": manifest.get("severity"),
                    "cves": manifest.get("cves") or [],
                    "restartedUnits": units_to_restart,
                    "bundleSha256": verified["bundleSha256"],
                })
                refresh_status_snapshot(prefix, etc, state)
                raise UpdateError("Health check failed after applying update; automatically rolled back to previous release.")

            patch_record = {
                "patchId": patch_id or f"release-{new_version}",
                "bundleType": bundle_type,
                "version": new_version,
                "appliedAt": now_iso(),
                "advisoryId": manifest.get("advisoryId"),
                "severity": manifest.get("severity") or "feature",
                "cves": manifest.get("cves") or [],
                "releaseNotes": manifest.get("releaseNotes") or "",
                "bundleSha256": verified["bundleSha256"],
                "restartedUnits": units_to_restart,
            }
            next_meta = {
                "schema": SCHEMA_VERSION,
                "version": new_version,
                "target": current_target,
                "currentRelease": next_release.name,
                "previousRelease": prev_release.name,
                "patchLevel": next_patch_level,
                "appliedPatches": ([patch_record] + [p for p in applied_patches if isinstance(p, dict)])[:100],
                "updatedAt": now_iso(),
            }
            write_json_atomic(etc / "installed-manifest.json", next_meta, mode=0o644)
            append_audit(audit_log, {
                "action": f"apply-{bundle_type}",
                "status": "APPLIED",
                "version": new_version,
                "fromVersion": current_version,
                "patchId": patch_id,
                "advisoryId": manifest.get("advisoryId"),
                "severity": manifest.get("severity"),
                "cves": manifest.get("cves") or [],
                "restartedUnits": units_to_restart,
                "bundleSha256": verified["bundleSha256"],
            })
            snapshot = refresh_status_snapshot(prefix, etc, state)
            return {"status": "APPLIED", "release": next_release.name, "previousRelease": prev_release.name, "restartedUnits": units_to_restart, "snapshot": snapshot}


def publish_desktop_bundle(
    bundle_path: Path,
    *,
    prefix: Path = DEFAULT_PATHS["prefix"],
    etc: Path = DEFAULT_PATHS["etc"],
    state: Path = DEFAULT_PATHS["state"],
    keys_dir: Optional[Path] = None,
    openssl_bin: Optional[str] = None,
) -> Dict[str, Any]:
    keys = keys_dir or (etc / "release-keys")
    current_link = prefix / "current"
    current_dir = current_link.resolve() if current_link.exists() else None
    current_version = (current_dir / "VERSION").read_text(encoding="utf-8").strip() if current_dir and (current_dir / "VERSION").is_file() else None
    ossl = openssl_bin or (str(current_dir / "bin" / "openssl") if current_dir else "openssl")
    desktop_root = prefix / "updates" / "desktop"
    downloads_root = prefix / "downloads"
    desktop_root.mkdir(parents=True, exist_ok=True)
    downloads_root.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="qsvc-desktop-stage-") as tmp:
        tmp_path = Path(tmp)
        verified = verify_and_unpack_desktop_bundle(
            bundle_path,
            tmp_path,
            keys,
            ossl,
            current_server_version=current_version,
        )
        manifest = verified["manifest"]
        version = manifest["version"]
        version_dir = desktop_root / version
        stage_dir = desktop_root / f".staging-{version}-{os.getpid()}"
        if stage_dir.exists():
            shutil.rmtree(stage_dir)
        stage_dir.mkdir(parents=True, mode=0o755)
        try:
            for art in manifest["artifacts"]:
                src = tmp_path / art["filename"]
                shutil.copy2(str(src), str(stage_dir / art["filename"]))
                (stage_dir / art["filename"]).chmod(0o644)
                # Keep web /downloads mirror synchronized with verified desktop artifacts.
                dst_dl = downloads_root / art["filename"]
                shutil.copy2(str(src), str(dst_dl))
                dst_dl.chmod(0o644)
            if version_dir.exists():
                backup_dir = desktop_root / f".old-{version}-{os.getpid()}"
                os.replace(str(version_dir), str(backup_dir))
                os.replace(str(stage_dir), str(version_dir))
                shutil.rmtree(backup_dir, ignore_errors=True)
            else:
                os.replace(str(stage_dir), str(version_dir))
            # Atomically publish signed manifest & sidecars last so clients never see partial releases.
            for src_file, dst_name in (
                (verified["manifestPath"], "desktop-manifest.json"),
                (verified["edSig"], "desktop-manifest.ed25519.sig"),
                (verified["mlSig"], "desktop-manifest.ml-dsa-65.sig"),
            ):
                dst_tmp = desktop_root / f".{dst_name}.{os.getpid()}"
                shutil.copy2(str(src_file), str(dst_tmp))
                dst_tmp.chmod(0o644)
                os.replace(str(dst_tmp), str(desktop_root / dst_name))
        finally:
            if stage_dir.exists():
                shutil.rmtree(stage_dir, ignore_errors=True)

        append_audit(state / "audit" / "updates.jsonl", {
            "action": "publish-desktop",
            "status": "PUBLISHED",
            "version": version,
            "advisoryId": manifest.get("advisoryId"),
            "severity": manifest.get("severity"),
            "cves": manifest.get("cves") or [],
            "bundleSha256": verified["bundleSha256"],
            "artifactCount": len(manifest["artifacts"]),
        })
        snapshot = refresh_status_snapshot(prefix, etc, state)
        return {"status": "PUBLISHED", "version": version, "artifacts": len(manifest["artifacts"]), "snapshot": snapshot}


def rollback_release(
    target_release: Optional[str] = None,
    *,
    prefix: Path = DEFAULT_PATHS["prefix"],
    etc: Path = DEFAULT_PATHS["etc"],
    state: Path = DEFAULT_PATHS["state"],
    lock_path: Path = DEFAULT_PATHS["lock"],
    restart_fn: Optional[Callable[[Sequence[str]], None]] = None,
    doctor_fn: Optional[Callable[[], bool]] = None,
) -> Dict[str, Any]:
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("w") as lock_file:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        current_link = prefix / "current"
        if not current_link.exists():
            raise UpdateError("No active installation found")
        prev_release = current_link.resolve()
        installed = read_json_safe(etc / "installed-manifest.json", {}) or {}
        chosen_name = target_release or installed.get("previousRelease")
        if not chosen_name or not SAFE_ID_RE.match(str(chosen_name)):
            raise UpdateError("No previous release available to roll back to")
        target_dir = (prefix / "releases" / str(chosen_name)).resolve()
        if not target_dir.is_dir() or target_dir.parent != (prefix / "releases").resolve():
            raise UpdateError(f"Rollback release directory not found: {chosen_name}")
        if target_dir == prev_release:
            raise UpdateError(f"Release {chosen_name} is already active")

        atomic_symlink_swap(current_link, target_dir)

        def default_restart(units: Sequence[str]) -> None:
            subprocess.run(["systemctl", "restart", *units], check=True, timeout=120)

        def default_doctor() -> bool:
            return subprocess.run([str(DEFAULT_PATHS["qsvc_bin"]), "doctor"], timeout=120).returncode == 0

        do_restart = restart_fn or default_restart
        do_doctor = doctor_fn or default_doctor
        do_restart(ALL_SERVICE_UNITS)
        ok = bool(do_doctor())
        target_version = (target_dir / "VERSION").read_text(encoding="utf-8").strip() if (target_dir / "VERSION").is_file() else str(chosen_name)
        installed["version"] = target_version
        installed["currentRelease"] = target_dir.name
        installed["previousRelease"] = prev_release.name
        installed["updatedAt"] = now_iso()
        write_json_atomic(etc / "installed-manifest.json", installed, mode=0o644)
        append_audit(state / "audit" / "updates.jsonl", {
            "action": "rollback",
            "status": "ROLLED_BACK" if ok else "ROLLBACK_DEGRADED",
            "version": target_version,
            "fromRelease": prev_release.name,
            "toRelease": target_dir.name,
            "restartedUnits": list(ALL_SERVICE_UNITS),
        })
        snapshot = refresh_status_snapshot(prefix, etc, state)
        if not ok:
            raise UpdateError("Rollback switched symlinks, but health checks reported issues. Review sudo qsvc-native logs.")
        return {"status": "ROLLED_BACK", "activeRelease": target_dir.name, "previousRelease": prev_release.name, "snapshot": snapshot}


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="QS-VC air-gapped update & patch engine")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("airgap-status")
    sub.add_parser("write-status")
    sub.add_parser("export-receipt")

    p_verify = sub.add_parser("verify-update")
    p_verify.add_argument("bundle", type=Path)

    p_apply = sub.add_parser("apply-update")
    p_apply.add_argument("bundle", type=Path)
    p_apply.add_argument("--dry-run", action="store_true")
    p_apply.add_argument("--apply-migrations", action="store_true")
    p_apply.add_argument("--db-backup-confirmed", action="store_true")
    p_apply.add_argument("--force-reapply", action="store_true")

    p_desktop = sub.add_parser("publish-desktop")
    p_desktop.add_argument("bundle", type=Path)

    p_rollback = sub.add_parser("rollback")
    p_rollback.add_argument("release", nargs="?")

    args = parser.parse_args(argv)
    prefix = Path(os.environ.get("QSVC_PREFIX", str(DEFAULT_PATHS["prefix"])))
    etc = Path(os.environ.get("QSVC_ETC", str(DEFAULT_PATHS["etc"])))
    state = Path(os.environ.get("QSVC_STATE", str(DEFAULT_PATHS["state"])))
    lock_path = Path(os.environ.get("QSVC_LOCK", str(DEFAULT_PATHS["lock"])))

    try:
        if args.command == "airgap-status":
            snap = build_status_snapshot(prefix, etc, state)
            print(json.dumps(snap, indent=2, sort_keys=True))
            return 0
        if args.command == "write-status":
            snap = refresh_status_snapshot(prefix, etc, state)
            print(json.dumps({"ok": True, "serverVersion": snap["serverVersion"], "airgapMode": snap["airgapMode"]}))
            return 0
        if args.command == "export-receipt":
            snap = build_status_snapshot(prefix, etc, state)
            canonical = json.dumps(snap, sort_keys=True, separators=(",", ":")).encode("utf-8")
            receipt = {"receiptSha256": hashlib.sha256(canonical).hexdigest(), "status": snap}
            print(json.dumps(receipt, indent=2, sort_keys=True))
            return 0
        if args.command == "verify-update":
            res = apply_server_update(args.bundle, prefix=prefix, etc=etc, state=state, lock_path=lock_path, dry_run=True)
            print(json.dumps(res, indent=2, sort_keys=True))
            return 0
        if args.command == "apply-update":
            res = apply_server_update(
                args.bundle,
                prefix=prefix,
                etc=etc,
                state=state,
                lock_path=lock_path,
                dry_run=args.dry_run,
                apply_migrations=args.apply_migrations,
                db_backup_confirmed=args.db_backup_confirmed,
                force_reapply=args.force_reapply,
            )
            print(json.dumps(res, indent=2, sort_keys=True))
            return 0
        if args.command == "publish-desktop":
            res = publish_desktop_bundle(args.bundle, prefix=prefix, etc=etc, state=state)
            print(json.dumps(res, indent=2, sort_keys=True))
            return 0
        if args.command == "rollback":
            res = rollback_release(args.release, prefix=prefix, etc=etc, state=state, lock_path=lock_path)
            print(json.dumps(res, indent=2, sort_keys=True))
            return 0
    except UpdateError as err:
        print(f"QS-VC update error: {err}", file=sys.stderr)
        return 1
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
