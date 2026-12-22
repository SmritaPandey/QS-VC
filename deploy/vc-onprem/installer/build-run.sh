#!/usr/bin/env bash
# Build qsvc-server-setup-<version>.run: the self-extracting QS-VC server installer for Linux.
#
#   bash deploy/vc-onprem/installer/build-run.sh SIGNED_PACKAGE.tar.gz PUBLIC_KEY_DIR OUTPUT_DIR
#
# Inputs
#   SIGNED_PACKAGE.tar.gz  output of deploy/vc-onprem/offline/bundle.sh (already signed)
#   PUBLIC_KEY_DIR         folder with Ed25519.pub and ML-DSA-65.pub (public halves only)
#   OUTPUT_DIR             where the .run, its SHA-256 and its two signatures are written
# Environment
#   QSVC_VERIFIER_OPENSSL  static OpenSSL >= 3.5 for linux/amd64 (build-verifier.sh makes it)
#   QSVC_RELEASE_KEY_DIR   private Ed25519.key and ML-DSA-65.key used to sign the .run checksum
set -euo pipefail
[[ $# == 3 ]] || { echo 'Usage: build-run.sh SIGNED_PACKAGE.tar.gz PUBLIC_KEY_DIR OUTPUT_DIR' >&2; exit 2; }
here=$(cd -- "$(dirname -- "$0")" && pwd)
repo=$(cd -- "$here/../../.." && pwd)
package=$1; keys=$2; out=$3
verifier=${QSVC_VERIFIER_OPENSSL:?Set QSVC_VERIFIER_OPENSSL to the static OpenSSL built by build-verifier.sh}
signing_keys=${QSVC_RELEASE_KEY_DIR:?Set QSVC_RELEASE_KEY_DIR to the trusted .run signing keys}
for key in Ed25519 ML-DSA-65; do
  [[ -r $signing_keys/$key.key ]] || { echo "Missing $key signing key" >&2; exit 2; }
done
if [[ -n ${QSVC_UPDATE_DROP_DIR:-} && ! -d $QSVC_UPDATE_DROP_DIR ]]; then
  echo 'An administrator drop requires an existing directory.' >&2
  exit 2
fi
MAKESELF_TAG=release-2.7.1
MAKESELF_COMMIT=3815292f7359a4ccab8e27bdbe8a844947c51e4c

for f in "$package" "$keys/Ed25519.pub" "$keys/ML-DSA-65.pub" "$verifier"; do [[ -f $f ]] || { echo "Missing $f" >&2; exit 2; }; done
# The native Linux builder checks static linkage before the verifier enters the signed inventory.
work=$(mktemp -d); trap 'rm -rf -- "$work"' EXIT
stage="$work/qsvc-server-setup"; mkdir -p "$stage/bin" "$stage/keys"
QSVC_OPENSSL="${QSVC_SIGNING_OPENSSL:-openssl}" bash "$here/../scripts/install-archive.sh" "$package" "$work/payload" - "$keys/Ed25519.pub" "$keys/ML-DSA-65.pub" --verify-only
version=$(cat "$work/payload/VERSION")
cmp "$verifier" "$work/payload/bin/openssl"
if [[ -z ${QSVC_MAKESELF_DIR:-} ]]; then
  git clone -q --depth 1 --branch "$MAKESELF_TAG" https://github.com/megastep/makeself.git "$work/makeself"
  QSVC_MAKESELF_DIR="$work/makeself"
fi
[[ $(git -C "$QSVC_MAKESELF_DIR" rev-parse HEAD) == "$MAKESELF_COMMIT" ]] || { echo 'makeself revision mismatch' >&2; exit 2; }
mkdir "$work/tool"
git -C "$QSVC_MAKESELF_DIR" archive "$MAKESELF_COMMIT" | tar -xf - -C "$work/tool"
install -m 0755 "$verifier" "$stage/bin/openssl"
install -m 0644 "$keys/Ed25519.pub" "$keys/ML-DSA-65.pub" "$stage/keys/"
install -m 0644 "$package" "$stage/QS-VC-On-prem-Installer.tar.gz"
install -m 0755 "$here/native-entry.sh" "$stage/setup.sh"
mkdir "$stage/scripts" "$stage/release" "$stage/native-linux"
install -m 0644 "$here/../scripts/"{install,install-archive}.sh "$stage/scripts/"
install -m 0644 "$here/../release/"{verify.sh,manifest.py} "$stage/release/"
install -m 0644 "$here/../native-linux/validate.sh" "$stage/native-linux/"
if grep -q DRAFT-EULA-PLACEHOLDER "$here/EULA.txt" && [[ ${QSVC_ALLOW_DRAFT_EULA:-} != test-build-only ]]; then
  echo 'EULA.txt still contains the draft placeholder. Add the approved licence text (or set QSVC_ALLOW_DRAFT_EULA=test-build-only for internal test builds).' >&2; exit 2
fi
install -m 0644 "$here/EULA.txt" "$stage/EULA.txt"
echo "$version" >"$stage/VERSION"


mkdir -p "$out"; out=$(cd -- "$out" && pwd)
run="$out/qsvc-server-setup-$version.run"
[[ ! -e $run ]] || { echo "$run already exists" >&2; exit 1; }
COPYFILE_DISABLE=1 bash "$work/tool/makeself.sh" --nocomp --sha256 --nox11 --tar-quietly \
  --tar-extra "--no-xattrs --no-acls" \
  "$stage" "$run" "QS-VC Server Setup $version" ./setup.sh >/dev/null
( cd "$out" && { command -v sha256sum >/dev/null && sha256sum "$(basename "$run")" || shasum -a 256 "$(basename "$run")"; } >"$(basename "$run").sha256" )
ossl=${QSVC_SIGNING_OPENSSL:-openssl}
"$ossl" pkeyutl -sign -inkey "$signing_keys/Ed25519.key" -rawin -in "$run.sha256" -out "$run.sha256.ed25519.sig"
"$ossl" pkeyutl -sign -inkey "$signing_keys/ML-DSA-65.key" -rawin -in "$run.sha256" -out "$run.sha256.ml-dsa-65.sig"
bash "$here/verify-update.sh" "$run" "$keys" "$ossl"
if [[ -n ${QSVC_UPDATE_DROP_DIR:-} ]]; then
  drop="$QSVC_UPDATE_DROP_DIR/qsvc-server-setup-$version"
  [[ ! -e $drop && ! -L $drop ]] || { echo "Update handoff already exists: $drop" >&2; exit 1; }
  staging=$(mktemp -d "$QSVC_UPDATE_DROP_DIR/.qsvc-update.XXXXXX")
  install -m 0644 "$run" "$run.sha256" "$run.sha256.ed25519.sig" "$run.sha256.ml-dsa-65.sig" "$staging/"
  cat "$work/payload/CHANGELOG.md" >"$staging/CHANGELOG.md"
  chmod 0750 "$staging"
  python3 -c 'import os, sys; os.rename(sys.argv[1], sys.argv[2])' "$staging" "$drop"
  printf 'Published signed update to administrator drop: %s\n' "$drop"
fi
ls -la "$out"
echo "Built $run"
