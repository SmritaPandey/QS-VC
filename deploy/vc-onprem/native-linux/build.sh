#!/usr/bin/env bash
# Build on a clean, matching native Linux release worker, never on a customer server.
set -euo pipefail
[[ $# == 2 && $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?$ && ! -e $2 ]] || { echo 'Usage: build.sh VERSION NEW_OUTPUT_DIR' >&2; exit 2; }
[[ $(uname -sm) == "Linux x86_64" && $(node -p 'process.versions.node.split(".")[0]') == 22 ]] || { echo 'Build on target Linux x86-64 with Node 22' >&2; exit 2; }
. /etc/os-release
case "$ID:$VERSION_ID" in
  rocky:9|rocky:9.*|rhel:9|rhel:9.*) target=el9 ;;
  ubuntu:24.04) target=ubuntu24.04 ;;
  *) echo 'Use an EL9 or Ubuntu 24.04 builder' >&2; exit 2 ;;
esac
: "${QSVC_ONPREM_LICENSE_PUBLIC_KEY:?Supply trusted licence public key}" "${QSVC_VERIFIER_OPENSSL:?Supply the static verifier}"
file "$QSVC_VERIFIER_OPENSSL" | grep -Eq 'x86-64.*(statically linked|static-pie linked)' || { echo 'Expected a static Linux amd64 verifier' >&2; exit 2; }
"$QSVC_VERIFIER_OPENSSL" asn1parse -in "$QSVC_ONPREM_LICENSE_PUBLIC_KEY" | grep -E 'OBJECT *:ED25519$' >/dev/null
if [[ -n ${QSVC_ONPREM_LICENSE_PREVIOUS_PUBLIC_KEY:-} ]]; then
  "$QSVC_VERIFIER_OPENSSL" asn1parse -in "$QSVC_ONPREM_LICENSE_PREVIOUS_PUBLIC_KEY" | grep -E 'OBJECT *:ED25519$' >/dev/null
fi
out=$(realpath -m "$2")
base=$(cd "$(dirname "$0")/.." && pwd)
cd "$base/../.."
export MEDIASOUP_SKIP_WORKER_PREBUILT_DOWNLOAD=true
npm ci --no-audit --no-fund
VITE_DEPLOYMENT=onprem npm run build
mkdir -p "$out"/{bin,trial,frontend/web,native-linux,operator,installer}
printf '%s\n' "$1" > "$out/VERSION"
printf '%s-x86_64\n' "$target" > "$out/TARGET"
install -m 755 "$QSVC_VERIFIER_OPENSSL" "$out/bin/openssl"
install -m 755 "$(command -v node)" "$out/bin/node"
install -m 644 "$QSVC_ONPREM_LICENSE_PUBLIC_KEY" "$out/trial/license-public.pem"
if [[ -n ${QSVC_ONPREM_LICENSE_PREVIOUS_PUBLIC_KEY:-} ]]; then
 install -m 644 "$QSVC_ONPREM_LICENSE_PREVIOUS_PUBLIC_KEY" "$out/trial/license-public-previous.pem"
fi
cp "$base/stack/trial/"{state,gateway,stop-at-expiry}.cjs "$out/trial/"
cp "$base/native-linux/"{setup.sh,configure.py,qsvc-native,answers.example.env,create-admin.cjs,update_engine.py} "$out/native-linux/"
cp "$base/installer/"{activate.py,site-address.sh,EULA.txt} "$out/native-linux/"
cp "$base/operator/"setup.{bat,sh,py} "$out/operator/"
cp "$base/installer/verify-update.sh" "$out/installer/"
mkdir -p "$out/release"
cp "$base/release/"{verify.sh,manifest.py,verify-bundle.py} "$out/release/"
cp "$base/release/CHANGELOG.md" "$out/"
cp -R "$base/docs" "$out/onprem-docs"
cp package.json package-lock.json "$out/"
for service in auth meeting signaling sfu recording mcu; do
 mkdir -p "$out/services/$service"
 cp "services/$service/package.json" "$out/services/$service/"
 if [[ $service != mcu ]]; then cp -R "services/$service/dist" "$out/services/$service/"; fi
done
cp frontend/web/package.json "$out/frontend/web/"
cp -R frontend/web/dist "$out/frontend/web/"
mkdir "$out/db"
cp -R db/migrations db/migrate.js "$out/db/"
cp -R shared "$out/"
if [[ -n ${QSVC_NATIVE_PACKAGES_DIR:-} ]]; then
 ext=rpm; [[ $target != ubuntu24.04 ]] || ext=deb
 mkdir "$out/packages"
 install -m 644 "$QSVC_NATIVE_PACKAGES_DIR"/*."$ext" "$out/packages/"
fi
if [[ -n ${QSVC_CLIENTS_DIR:-} ]]; then
 mkdir "$out/clients"
 find "$QSVC_CLIENTS_DIR" -maxdepth 1 -type f \( -name 'QS-VC-*.zip' -o -name '*.exe' -o -name '*.msi' -o -name '*.dmg' -o -name '*.pkg' -o -name '*.deb' -o -name '*.rpm' -o -name '*.AppImage' -o -name 'desktop-manifest.json' -o -name 'desktop-manifest.*.sig' \) -exec install -m 644 {} "$out/clients/" \;
fi
cd "$out"
npm ci --omit=dev --no-audit --no-fund
# npm's workspace links and CLI shims must not escape the signed inventory.
python3 - <<'PY'
from pathlib import Path
import shutil
root=Path.cwd()
for link in sorted(root.rglob('*'),key=lambda p:len(p.parts),reverse=True):
 if not link.is_symlink():continue
 src=link.resolve(strict=True)
 src.relative_to(root)
 if src.is_dir() and link.parent==root/'node_modules/@qsvc':
  link.unlink() # services run by absolute path, never through npm workspace aliases
 elif src.is_file():
  link.unlink();shutil.copy2(src,link)
 else:raise SystemExit(f'Unsupported directory link: {link}')
PY
(cd services/sfu && node -e 'require("mediasoup").createWorker().then(w=>w.close()).catch(e=>{console.error(e);process.exit(1)})')
bash "$base/native-linux/validate.sh" "$out"
