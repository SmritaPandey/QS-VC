#!/usr/bin/env bash
# Build on a native x86-64 Linux signing station with static libc, Perl, make and GCC.
set -euo pipefail
[[ $# == 1 && $(uname -sm) == "Linux x86_64" && ! -e $1 ]] || { echo 'Use build-verifier.sh NEW_OUTPUT on x86-64 Linux' >&2; exit 2; }
out=$(realpath -m "$1")
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
git clone -q --depth 1 --branch openssl-3.5.9 https://github.com/openssl/openssl.git "$work/src"
cd "$work/src"
[[ $(git rev-parse HEAD) == 45e844fa2a14ec92d146bd8f5778ac130b6625fb ]]
./Configure linux-x86_64 no-shared no-module no-dso no-tests no-docs -static --prefix=/opt/qsvc-verify
make -j"$(nproc)" build_programs
strip apps/openssl
apps/openssl list -signature-algorithms > "$work/algorithms"
grep -q ML-DSA-65 "$work/algorithms"
install -m 0755 apps/openssl "$out"
