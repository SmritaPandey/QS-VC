#!/usr/bin/env bash
set -euo pipefail
[[ $# == 5 ]] || { echo 'Usage: stage-server-package.sh SIGNED_TAR_GZ INSTALLER_DIRECTORY TRUSTED_ED25519_PUB TRUSTED_ML_DSA_65_PUB VERSIONED_BASENAME' >&2; exit 2; }
scripts=$(cd -- "$(dirname -- "$0")" && pwd)
source_archive=$(realpath -- "$1")
destination=$(cd -- "$2" && pwd)
filename=$5
[[ $filename =~ ^QS-VC-On-prem-Installer-[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?\.tar\.gz$ ]] || {
  echo 'Use a versioned native archive basename.' >&2
  exit 2
}
[[ ! -e $destination/$filename && ! -L $destination/$filename && ! -e $destination/$filename.sha256 && ! -L $destination/$filename.sha256 ]] || {
  echo 'A package or checksum with that version already exists.' >&2
  exit 1
}
work=$(mktemp -d "$destination/.qsvc-stage.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
cp -- "$source_archive" "$work/$filename"
mkdir "$work/payload"
bash "$scripts/install-archive.sh" "$work/$filename" "$work/verified" - "$3" "$4" --verify-only
chmod 0644 "$work/$filename"
if command -v sha256sum >/dev/null; then
  ( cd -- "$work" && sha256sum "$filename" >"$filename.sha256" )
else
  ( cd -- "$work" && shasum -a 256 "$filename" >"$filename.sha256" )
fi
# The portal reports the archive ready only after its checksum is staged too.
ln -- "$work/$filename" "$destination/$filename"
ln -- "$work/$filename.sha256" "$destination/$filename.sha256"
echo 'Verified server package staged.'
