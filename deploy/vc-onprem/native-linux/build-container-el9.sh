#!/usr/bin/env bash
# Build signed EL9 .run and offline tar.gz from macOS/Linux with Docker Desktop or Docker Engine.
# Source and native npm build output stay in the container filesystem (not a macOS bind mount),
# because Meson dependency archives contain symlinks that Docker Desktop's host mounts mishandle.
set -euo pipefail
[[ $# == 6 ]] || { echo 'Usage: build-container-el9.sh VERSION NEW_OUTPUT_DIR RELEASE_KEY_DIR LICENSE_KEY_DIR STATIC_OPENSSL MAKESELF_GIT_DIR' >&2; exit 2; }
version=$1
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?$ ]] || { echo 'Invalid release version' >&2; exit 2; }
repo=$(cd "$(dirname "$0")/../../.." && pwd)
out=$(python3 -c 'import os,sys;print(os.path.abspath(sys.argv[1]))' "$2")
release_keys=$(cd "$3" && pwd)
license_keys=$(cd "$4" && pwd)
verifier=$(cd "$(dirname "$5")" && pwd)/$(basename "$5")
makeself=$(cd "$6" && pwd)
for f in "$release_keys/Ed25519.key" "$release_keys/ML-DSA-65.key" "$release_keys/Ed25519.pub" "$release_keys/ML-DSA-65.pub" \
  "$license_keys/license-public.pem" "$verifier"; do
  [[ -f $f ]] || { echo "Missing required release input: $f" >&2; exit 2; }
done
[[ -f $license_keys/license-public-previous.pem ]] || echo 'No previous license public key provided; this release will accept only the new license key.' >&2
[[ $(git -C "$makeself" rev-parse HEAD) == 3815292f7359a4ccab8e27bdbe8a844947c51e4c ]] || { echo 'makeself revision mismatch' >&2; exit 2; }
[[ ! -e $out && ! -e $out.tar.gz && ! -e $out-installers ]] || { echo 'Choose a new output path; existing releases are preserved.' >&2; exit 2; }

work=$(mktemp -d "${TMPDIR:-/tmp}/qsvc-el9-build.XXXXXX")
container="qsvc-el9-build-$$-$RANDOM"
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  rm -rf "$work"
  if [[ -d $out ]] && [[ -z $(find "$out" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
    rmdir "$out"
  fi
}
trap cleanup EXIT

# Snapshot only the committed tree plus tracked working changes. This excludes local node_modules,
# key material, and unrelated untracked files. Tracked source edits are preserved in the build.
git -C "$repo" archive --format=tar HEAD >"$work/source.tar"
git -C "$repo" diff --binary HEAD >"$work/working.patch"

docker build --platform linux/amd64 -f "$repo/deploy/vc-onprem/native-linux/Dockerfile.el9-build" \
  -t qsvc-native-el9-builder:0.1.0 "$repo/deploy/vc-onprem/native-linux"
mkdir -p "$out"
cp "$license_keys/license-public.pem" "$work/"
if [[ -f $license_keys/license-public-previous.pem ]]; then
  cp "$license_keys/license-public-previous.pem" "$work/"
fi
image=qsvc-native-el9-builder:0.1.0
docker run --rm --platform linux/amd64 --name "$container" \
  -v "$work:/inputs:ro" -v "$verifier:/tools/openssl:ro" -v "$out:/handoff" \
  -e QSVC_VERIFIER_OPENSSL=/tools/openssl -e QSVC_ONPREM_LICENSE_PUBLIC_KEY=/inputs/license-public.pem \
  "$image" bash -euc '
    command -v cmp
    tar xf /inputs/source.tar
    if [[ -s /inputs/working.patch ]]; then git apply /inputs/working.patch; fi
    if [[ -f /inputs/license-public-previous.pem ]]; then
      export QSVC_ONPREM_LICENSE_PREVIOUS_PUBLIC_KEY=/inputs/license-public-previous.pem
    fi
    export PATH=/tools:$PATH
    bash deploy/vc-onprem/native-linux/build.sh "$1" /payload
    tar czf /handoff/.compiled.tar.gz -C /payload .
  ' build "$version"
mkdir "$work/release"
cp -R "$repo/deploy/vc-onprem/"{release,installer,scripts,native-linux} "$work/release/"
docker run --rm --network none --platform linux/amd64 \
  -v "$work/release:/release:ro" -v "$out:/handoff" \
  -v "$release_keys:/keys:ro" -v "$verifier:/tools/openssl:ro" -v "$makeself:/makeself:ro" \
  -e QSVC_VERIFIER_OPENSSL=/tools/openssl -e QSVC_SIGNING_OPENSSL=/tools/openssl \
  -e QSVC_RELEASE_KEY_DIR=/keys -e QSVC_MAKESELF_DIR=/makeself \
  "$image" bash -euc '
    export PATH=/tools:$PATH
    git config --global --add safe.directory /makeself
    mkdir /payload
    tar xzf /handoff/.compiled.tar.gz -C /payload
    bash /release/native-linux/validate.sh /payload
    bash /release/release/sign.sh /payload /keys/Ed25519.key /keys/ML-DSA-65.key
    archive="/handoff/QS-VC-On-prem-Installer-$1.tar.gz"
    tar czf "$archive" -C /payload .
    cd /handoff
    sha256sum "$(basename "$archive")" > "$archive.sha256"
    bash /release/installer/build-run.sh "$archive" /keys /handoff/installers
    bash "/handoff/installers/qsvc-server-setup-$1.run" -- --verify-only
    rm /handoff/.compiled.tar.gz
  ' sign "$version"
