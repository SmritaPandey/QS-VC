#!/usr/bin/env bash
# No staged scripts are loaded until the independent keys and exact inventory pass.
set -euo pipefail
[[ $# -ge 4 ]] || { echo 'Usage: install.sh RELEASE ANSWERS_OR_DASH ED25519_PUB ML_DSA_65_PUB [options]' >&2; exit 2; }
base=$(cd "$(dirname "$0")/.." && pwd)
release=$(cd "$1" && pwd); answers=$2
bash "$base/release/verify.sh" "$release" "$3" "$4"
bash "$base/native-linux/validate.sh" "$release"
if [[ ${5:-} == --verify-only ]]; then echo 'Native inventory and both signatures verified'; exit 0; fi
[[ $EUID == 0 ]] || { echo 'Run installation as root' >&2; exit 2; }
. /etc/os-release
case "$ID:$VERSION_ID" in
 rocky:9|rocky:9.*|rhel:9|rhel:9.*) target=el9 ;;
 ubuntu:24.04) target=ubuntu24.04 ;;
 *) echo 'Use Rocky/RHEL 9 or Ubuntu 24.04' >&2; exit 2 ;;
esac
[[ $(cat "$release/TARGET") == "$target-$(uname -m)" ]] || { echo 'Native release does not match this OS/CPU' >&2; exit 2; }
[[ ! -e /etc/qsvc/runtime && ! -e /etc/qsvc/native/service.env ]] || { echo 'Existing installation detected. Use the matching maintenance path. No automatic conversion.' >&2; exit 2; }
umask 077
work=$(mktemp -d /var/tmp/qsvc-config.XXXXXXXX)
trap 'rm -rf "$work"' EXIT
install -m 600 "$3" "$work/Ed25519.pub"
install -m 600 "$4" "$work/ML-DSA-65.pub"
shift 4
if [[ $answers != - ]]; then set -- --silent --answers "$answers" "$@"; fi
python3 "$release/native-linux/configure.py" "$work/settings" --keys "$work" "$@"
QSVC_RELEASE_KEYS_DIR="$work" bash "$release/native-linux/setup.sh" "$release" "$work/settings"
