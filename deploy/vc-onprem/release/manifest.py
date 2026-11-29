#!/usr/bin/env python3
"""Create or verify the exact file inventory of a staged release."""
import argparse
import hashlib
import json
from pathlib import Path

VM_IMAGE_SUFFIXES = {".vhd", ".vhdx", ".vmdk", ".qcow", ".qcow2", ".ova", ".ovf", ".iso"}

METADATA = {"manifest.json", "manifest.ed25519.sig", "manifest.ml-dsa-65.sig"}


def inventory(root):
    entries = {}
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise ValueError("Release contains a symbolic link")
        if path.is_dir():
            continue
        name = path.relative_to(root).as_posix()
        if name in METADATA:
            continue
        if not path.is_file():
            raise ValueError("Release contains a non-regular file")
        digest = hashlib.sha256()
        with path.open("rb") as content:
            # Chunked read: hashlib.file_digest needs Python 3.11, but Rocky/RHEL 9 and
            # Amazon Linux 2023 ship Python 3.9.
            for block in iter(lambda: content.read(1 << 20), b""):
                digest.update(block)
        entries[name] = digest.hexdigest()
    if not entries:
        raise ValueError("Release payload is empty")
    return entries


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("operation", choices=("create", "verify"))
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    manifest = args.directory / "manifest.json"
    payload = {"schema": 1, "sha256": inventory(args.directory)}
    if args.operation == "create":
        for name in payload["sha256"]:
            if Path(name).suffix.lower() in VM_IMAGE_SUFFIXES:
                raise SystemExit(f"Customer releases must not contain VM or OS images: {name}")
        with manifest.open("x", encoding="utf-8") as output:
            json.dump(payload, output, sort_keys=True, indent=2)
            output.write("\n")
    elif json.loads(manifest.read_text(encoding="utf-8")) != payload:
        raise SystemExit("Release file inventory or checksum mismatch")


if __name__ == "__main__":
    main()
