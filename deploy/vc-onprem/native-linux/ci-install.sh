#!/usr/bin/env bash
# Only run in a clean, disposable GitHub-hosted runner. Never targets a remote host.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${RUNNER_OS:-} == Linux ]]
[[ $# == 1 && ( $1 == run || $1 == archive ) ]]
base=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
sudo apt-get update -qq
sudo apt-get install -y build-essential perl linux-libc-dev file git caddy postgresql postgresql-contrib redis-server python3-pip python3-venv
sudo systemctl start postgresql redis-server
mkdir "$tmp/tools" "$tmp/keys"
bash "$base/installer/build-verifier.sh" "$tmp/tools/openssl"
export PATH="$tmp/tools:$PATH" QSVC_VERIFIER_OPENSSL="$tmp/tools/openssl" QSVC_RELEASE_KEY_DIR="$tmp/keys"
export QSVC_ALLOW_DRAFT_EULA=test-build-only
for key in Ed25519 ML-DSA-65; do
  openssl genpkey -algorithm "$key" -out "$tmp/keys/$key.key"
  openssl pkey -in "$tmp/keys/$key.key" -pubout -out "$tmp/keys/$key.pub"
done
export QSVC_ONPREM_LICENSE_PUBLIC_KEY="$tmp/keys/Ed25519.pub"
python3 -m unittest discover -s "$base/native-linux"
bash "$base/offline/bundle.sh" 0.0.1 "$tmp/release" "$tmp/keys/Ed25519.key" "$tmp/keys/ML-DSA-65.key"
ip=$(ip -4 route get 192.0.2.1 | awk '/src/ {for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}')
test -n "$ip"
openssl rand -hex 24 | sudo tee /root/native-password >/dev/null
sudo chmod 600 /root/native-password
sudo tee /root/native-answers >/dev/null <<ANSWERS
QSVC_ACCEPT_EULA=yes
QSVC_ADMIN_EMAIL=admin@example.invalid
QSVC_ADMIN_PASSWORD_FILE=/root/native-password
QSVC_SERVER_IP=$ip
QSVC_HTTPS_PORT=18443
QSVC_INSTALL_PACKAGES=no
ANSWERS
sudo chmod 600 /root/native-answers
if [[ $1 == run ]]; then
  sudo bash "$tmp/release-installers/qsvc-server-setup-0.0.1.run" -- --silent --answers /root/native-answers
else
  sudo env QSVC_OPENSSL="$QSVC_VERIFIER_OPENSSL" bash "$base/scripts/install-archive.sh" "$tmp/release.tar.gz" \
    /var/tmp/qsvc-verified /root/native-answers "$tmp/keys/Ed25519.pub" "$tmp/keys/ML-DSA-65.pub"
fi
sudo qsvc-native doctor
sudo -u postgres psql -d qsvc_native -Atc "SELECT count(*) FROM users WHERE role='admin' AND email='admin@example.invalid'" | grep -x 1
curl --fail --silent --noproxy '*' --cacert /opt/qsvc-native/downloads/QS-VC-Root-CA.crt "https://$ip:18443/" | grep -i '<html'
sudo qsvc-native restart
sudo qsvc-native doctor
