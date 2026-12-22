#!/usr/bin/env bash
set -euo pipefail
base=$(cd "$(dirname "$0")" && pwd)
export QSVC_OPENSSL="$base/bin/openssl"
# makeself removes the private extraction directory on exit.
exec bash "$base/scripts/install-archive.sh" "$base/QS-VC-On-prem-Installer.tar.gz" "$base/verified" - \
  "$base/keys/Ed25519.pub" "$base/keys/ML-DSA-65.pub" "$@"
