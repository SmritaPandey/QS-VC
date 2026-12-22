#!/usr/bin/env bash
# Build both customer formats from one native, signed inventory.
set -euo pipefail
[[ $# == 4 ]] || { echo 'Usage: bundle.sh VERSION NEW_OUTPUT_DIR ED25519_KEY ML_DSA_65_KEY' >&2; exit 2; }
base=$(cd "$(dirname "$0")/.." && pwd)
out=$(realpath -m "$2")
[[ ! -e $out && ! -e $out.tar.gz ]] || { echo 'Use a new output path' >&2; exit 2; }
bash "$base/native-linux/build.sh" "$1" "$out"
bash "$base/native-linux/validate.sh" "$out"
bash "$base/release/sign.sh" "$out" "$3" "$4"
bash "$base/release/verify.sh" "$out" "$QSVC_RELEASE_KEY_DIR/Ed25519.pub" "$QSVC_RELEASE_KEY_DIR/ML-DSA-65.pub"
archive=$(mktemp "${out}.tar.gz.XXXXXX")
trap 'rm -f "$archive"' EXIT
tar -C "$out" -czf "$archive" .
ln "$archive" "$out.tar.gz"
bash "$base/installer/build-run.sh" "$out.tar.gz" "$QSVC_RELEASE_KEY_DIR" "$out-installers"
printf 'Native archive: %s.tar.gz\n' "$out"
