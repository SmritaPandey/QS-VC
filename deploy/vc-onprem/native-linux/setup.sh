#!/usr/bin/env bash
# Trusted operator entry point. Verify the signed staged release BEFORE executing this script.
set -euo pipefail
umask 077
fail() { echo "QS-VC native setup: $*" >&2; exit 1; }
[[ $(id -u) == 0 && $# == 2 ]] || fail 'Usage: sudo setup.sh VERIFIED_RELEASE ROOT_ONLY_ANSWERS'
release=$(realpath "$1"); answers=$(realpath "$2")
[[ $(stat -c %a "$answers") == 600 && $(stat -c %u "$answers") == 0 ]] || fail 'Answers must be root-owned mode 600'
# The supplied answers are trusted operator shell configuration, never a web upload.
set -a; . "$answers"; set +a
[[ $(uname -m) == x86_64 ]] || fail 'Use a supported x86-64 Linux guest'
. /etc/os-release
case "$ID:${VERSION_ID%%.*}" in
 rocky:9|rhel:9) family=el9; redis_service=redis ;;
 ubuntu:24) [[ $VERSION_ID == 24.04 ]] || fail 'Use Ubuntu 24.04'; family=ubuntu; redis_service=redis-server ;;
 *) fail 'Use Rocky Linux 9, RHEL 9 or Ubuntu 24.04' ;;
esac
for cmd in systemctl flock ss python3 ip; do command -v "$cmd" >/dev/null || fail "Missing native host tool: $cmd"; done
exec 9>/run/qsvc-native-setup.lock
flock -n 9 || fail 'Another native installation is running'
[[ ! -e /etc/qsvc/runtime && ! -e /etc/qsvc/native && ! -e /opt/qsvc-native/current && ! -L /opt/qsvc-native/current ]] || fail 'Existing installation detected. Back up and use a reviewed migration or upgrade.'
[[ ! -e /usr/local/sbin/qsvc-native && ! -L /usr/local/sbin/qsvc-native && ! -e /usr/local/sbin/qsvc && ! -L /usr/local/sbin/qsvc ]] || fail 'Existing management commands detected; refusing to overwrite'
if compgen -G '/etc/systemd/system/qsvc-native-*.service' >/dev/null; then fail 'Existing native systemd service detected'; fi
[[ -d "$release/node_modules" ]] || fail 'Missing native production dependencies'
for file in VERSION services/{auth,meeting,signaling,sfu,recording}/dist/index.js frontend/web/dist/index.html trial/{state.cjs,gateway.cjs,license-public.pem,stop-at-expiry.cjs} native-linux/{qsvc-native,site-address.sh,create-admin.cjs,activate.py,update_engine.py} bin/{openssl,node}; do
 [[ -s "$release/$file" ]] || fail "Incomplete native release: $file"
done
node_bin="$release/bin/node"
[[ $("$node_bin" -p 'process.versions.node.split(".")[0]' 2>/dev/null) == 22 ]] || fail 'The signed package does not contain its Node.js 22 runtime'
cores=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 0)
memory_kib=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
case "${QSVC_TEST_MODE:-no}" in
 yes)
   [[ ${QSVC_EXPOSURE:-private} == private ]] || fail 'Small test mode requires private access'
   (( cores >= 2 && memory_kib >= 2560 * 1024 )) || fail 'Test guest needs 2 CPUs and at least 2560 MiB usable RAM'
   echo 'Experimental LAN test only. Use two participants and avoid recording.' >&2
   ;;
 no)
   (( cores >= 4 )) || fail "This host has $cores CPU cores; provide at least 4"
   (( memory_kib >= 8 * 1024 * 1024 )) || fail 'Provide at least 8 GiB of memory'
   ;;
 *) fail 'Invalid QSVC_TEST_MODE' ;;
esac
for path in /opt /var/lib; do
 available_kib=$(df -Pk "$path" | awk 'NR==2 {print $4}')
 (( available_kib >= 30 * 1024 * 1024 )) || fail "Provide at least 30 GiB free on the filesystem containing $path"
done
version=$(cat "$release/VERSION"); [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$ ]] || fail 'Invalid version'
. "$(dirname -- "${BASH_SOURCE[0]}")/site-address.sh"
[[ -n ${SFU_ANNOUNCED_IP:-} ]] || fail 'Set reachable SFU_ANNOUNCED_IP'
ip -o -4 addr show | awk '{split($4,ip,"/");print ip[1]}' | grep -Fx "${QSVC_SERVER_IP:-$SFU_ANNOUNCED_IP}" >/dev/null || fail 'Server IPv4 must be assigned to this guest before installation'
qsvc_site_address "$SFU_ANNOUNCED_IP" 443 && $QSVC_SITE_IP || fail 'Set a reachable non-loopback SFU IPv4 address'
QSVC_DOMAIN=${QSVC_DOMAIN:-$SFU_ANNOUNCED_IP}
QSVC_HTTPS_PORT=${QSVC_HTTPS_PORT:-443}
qsvc_site_address "$QSVC_DOMAIN" "$QSVC_HTTPS_PORT" || fail 'Use a DNS name or IPv4 and valid HTTPS port'
if [[ -n ${QSVC_SSO_DEFAULT_DOMAIN:-} ]]; then
  (qsvc_site_address "$QSVC_SSO_DEFAULT_DOMAIN" 443 && [[ $QSVC_SITE_IP == false && $QSVC_SSO_DEFAULT_DOMAIN == *.* ]]) \
    || fail 'QSVC_SSO_DEFAULT_DOMAIN must be the verified organisation email domain'
fi
[[ $QSVC_HTTPS_PORT != 80 && $QSVC_HTTPS_PORT != 3478 ]] || fail 'Use an HTTPS port other than 80 or 3478'
[[ ! $QSVC_HTTPS_PORT =~ ^(400[0-4]|4010)$ ]] || fail 'HTTPS port conflicts with an internal service'
web_ports=("$QSVC_HTTPS_PORT" 4000 4001 4002 4003 4004 4010)
for port in "${web_ports[@]}"; do
 if ss -Hltn "sport = :$port" | grep -q .; then fail "TCP port $port is already in use"; fi
done
[[ -f ${QSVC_TLS_CERT:-/missing} && -f ${QSVC_TLS_KEY:-/missing} ]] || fail 'Provide organization TLS certificate/key files'
mode=${QSVC_DATABASE_MODE:-}
if [[ -z $mode && -t 0 ]]; then read -r -p 'Database mode (existing/local): ' mode; fi
[[ $mode == local || $mode == existing ]] || fail 'Choose QSVC_DATABASE_MODE=existing or local'
if [[ $mode == local ]]; then
 [[ ${QSVC_APPLY_MIGRATIONS:-no} == yes ]] || fail 'Local setup requires QSVC_APPLY_MIGRATIONS=yes'
 [[ -n ${QSVC_ADMIN_EMAIL:-} ]] || fail 'Provide the first administrator email'
fi
export QSVC_ADMIN_EMAILS=${QSVC_ADMIN_EMAILS:-${QSVC_ADMIN_EMAIL:-}}
[[ -n $QSVC_ADMIN_EMAILS ]] || fail 'Supply QSVC_ADMIN_EMAILS for an existing installation or provision the first administrator'
if [[ -n ${QSVC_ADMIN_EMAIL:-} ]]; then
 [[ -f ${QSVC_ADMIN_PASSWORD_FILE:-} && $(stat -c '%u:%a' "$QSVC_ADMIN_PASSWORD_FILE") == 0:600 ]] || fail 'Administrator password file must be root-owned and mode 600'
 admin_password=$(<"$QSVC_ADMIN_PASSWORD_FILE")
 [[ ${#admin_password} -ge 12 && ${#admin_password} -le 128 ]] || fail 'Administrator password must be 12-128 characters'
 [[ $mode == local || -n ${MIGRATION_DATABASE_URL:-} ]] || fail 'Existing database requires owner credentials to create an administrator'
fi
export QSVC_EXPOSURE=${QSVC_EXPOSURE:-private}
export QSVC_AIRGAP_MODE=${QSVC_AIRGAP_MODE:-no}
export QSVC_UPDATE_CHANNEL=${QSVC_UPDATE_CHANNEL:-security}
[[ $QSVC_AIRGAP_MODE == yes || $QSVC_AIRGAP_MODE == no ]] || fail 'QSVC_AIRGAP_MODE must be yes or no'
[[ $QSVC_UPDATE_CHANNEL == security || $QSVC_UPDATE_CHANNEL == stable || $QSVC_UPDATE_CHANNEL == pilot ]] || fail 'Invalid QSVC_UPDATE_CHANNEL'
if [[ $QSVC_AIRGAP_MODE == yes && $QSVC_EXPOSURE != private ]]; then fail 'Air-gapped mode requires private Intranet exposure'; fi
admin_guard=
if [[ $QSVC_EXPOSURE == public ]]; then
 [[ $QSVC_DOMAIN == *.* && $QSVC_SITE_IP == false && ${QSVC_TLS_MODE:-organisation} == organisation && -z ${QSVC_TLS_CA:-} ]] || fail 'Internet exposure requires DNS and a publicly trusted organisation certificate'
 networks=$(python3 - "${QSVC_ADMIN_NETWORKS:-}" <<'PYNET'
import ipaddress,sys
allowed=[ipaddress.ip_network(x) for x in ("10.0.0.0/8","172.16.0.0/12","192.168.0.0/16","fc00::/7")]
nets=[ipaddress.ip_network(x) for x in sys.argv[1].split()]
if not nets or not all(any(n.version==a.version and n.subnet_of(a) for a in allowed) for n in nets):
    raise SystemExit("Supply private management CIDRs in QSVC_ADMIN_NETWORKS")
print(*nets)
PYNET
 )
 admin_guard="@restrictedAdmin {
 path /admin /admin/* /workspace /workspace/* /enterprise /enterprise/* /organisation/* /api/auth/admin /api/auth/admin/* /api/auth/enterprise /api/auth/enterprise/* /api/auth/workspace /api/auth/workspace/* /api/auth/meeting-admins /api/auth/meeting-admins/* /api/auth/sso/connections /api/auth/sso/connections/* /api/meetings/admin /api/meetings/admin/* /api/admin /api/admin/* /api/onprem/updates/* /updates/*
 not remote_ip $networks
 }
 handle @restrictedAdmin {
 respond 403
 }"
elif [[ $QSVC_EXPOSURE != private ]]; then fail 'Choose private or public exposure'; fi
if [[ ${QSVC_INSTALL_PACKAGES:-no} == yes ]]; then
 caddy_preinstalled=no
 command -v caddy >/dev/null && caddy_preinstalled=yes
 if [[ -d "$release/packages" ]]; then
   if [[ $family == el9 ]]; then
    compgen -G "$release/packages/*.rpm" >/dev/null || fail 'No offline RPMs for this target'
    dnf --disablerepo='*' install -y "$release"/packages/*.rpm
   else
    compgen -G "$release/packages/*.deb" >/dev/null || fail 'No offline DEBs for this target'
    DEBIAN_FRONTEND=noninteractive apt-get --no-download -y install "$release"/packages/*.deb
   fi
 elif [[ $QSVC_AIRGAP_MODE == yes ]]; then
   fail 'Air-gapped mode forbids online OS package downloads. Bundle offline packages or set QSVC_INSTALL_PACKAGES=no.'
 elif [[ $family == el9 ]]; then
   packages=(caddy postgresql)
   [[ $mode != local ]] || packages+=(postgresql-server postgresql-contrib redis)
   dnf install -y "${packages[@]}"
 else
   packages=(caddy postgresql-client)
   [[ $mode != local ]] || packages+=(postgresql postgresql-contrib redis-server)
   apt-get update
   DEBIAN_FRONTEND=noninteractive apt-get install -y "${packages[@]}"
 fi
 # Some package managers start the vendor example site. Never stop a pre-existing Caddy instance.
 if [[ $caddy_preinstalled == no ]] && systemctl cat caddy.service >/dev/null 2>&1; then
   systemctl disable --now caddy.service
 fi
fi
for optional in espeak-ng ffmpeg; do
 command -v "$optional" >/dev/null || echo "Optional native tool $optional missing. Install it from an approved package source for voice synthesis or live streaming." >&2
done
for cmd in caddy psql openssl runuser curl timeout; do command -v "$cmd" >/dev/null || fail "Native prerequisite missing: $cmd. Install approved packages or set QSVC_INSTALL_PACKAGES=yes."; done
[[ -z ${QSVC_TLS_CA:-} || -r $QSVC_TLS_CA ]] || fail 'Cannot read the TLS CA bundle'
cert_check=-checkhost
[[ $QSVC_SITE_IP != true ]] || cert_check=-checkip
openssl x509 -in "$QSVC_TLS_CERT" -noout "$cert_check" "$QSVC_DOMAIN" | grep -q 'does match' || fail 'Certificate does not cover the selected address'
openssl x509 -in "$QSVC_TLS_CERT" -noout -checkend 0 || fail 'Expired TLS certificate'
[[ $(openssl x509 -in "$QSVC_TLS_CERT" -pubkey -noout) == "$(openssl pkey -in "$QSVC_TLS_KEY" -passin pass: -pubout)" ]] || fail 'TLS key must match the certificate and support unattended startup'
[[ ! -e /opt/qsvc-native/releases/$version ]] || fail 'Existing release directory detected'
[[ ! -L /etc/qsvc ]] || fail '/etc/qsvc must not be a symbolic link'
id qsvc-native >/dev/null 2>&1 || useradd --system --user-group --home /var/lib/qsvc-native --shell /usr/sbin/nologin qsvc-native
if [[ ! -e /etc/qsvc ]]; then install -d -m 0755 -o root -g root /etc/qsvc; fi
[[ -d /etc/qsvc && -x /etc/qsvc ]] || fail 'The existing /etc/qsvc path is not a traversable directory; ask IT to review it'
runuser -u qsvc-native -- test -x /etc/qsvc || fail 'The existing /etc/qsvc permissions prevent the QS-VC service account from traversing the directory; ask IT to review it'
install -d -m 0750 -o root -g qsvc-native /etc/qsvc/native /opt/qsvc-native/releases /var/lib/qsvc-native
chmod 0755 /opt/qsvc-native /opt/qsvc-native/releases
target="/opt/qsvc-native/releases/$version"
[[ ! -e $target ]] || fail 'Release directory exists; use reviewed upgrade procedure'
cp -R "$release" "$target"
chown -R root:root "$target"
chmod -R go-w,go+rX "$target"
chmod 755 "$target/bin/openssl"
chmod 755 "$target/bin/node"
cd "$target"
if command -v restorecon >/dev/null; then restorecon -R "$target"; fi
release=$target
node_bin="$release/bin/node"
install -d -m 0755 -o root -g root /opt/qsvc-native/downloads /opt/qsvc-native/updates /opt/qsvc-native/updates/desktop /opt/qsvc-native/updates/staging /opt/qsvc-native/updates/history
install -d -m 0750 -o root -g root /var/lib/qsvc-native/audit /var/lib/qsvc-native/backups
if [[ -d "$release/clients" ]]; then
 cp -R "$release/clients/." /opt/qsvc-native/downloads/
 chmod -R go-w,go+rX /opt/qsvc-native/downloads
fi
# Pin verified Ed25519 + ML-DSA-65 release public keys for future offline server & desktop updates.
release_keys_src="${QSVC_RELEASE_KEYS_DIR:-$release/release-keys}"
if [[ -f "$release_keys_src/Ed25519.pub" && -f "$release_keys_src/ML-DSA-65.pub" ]]; then
 "$release/bin/openssl" asn1parse -in "$release_keys_src/Ed25519.pub" | grep -Eq 'OBJECT *:ED25519$' || fail 'Invalid Ed25519 release public key'
 "$release/bin/openssl" asn1parse -in "$release_keys_src/ML-DSA-65.pub" | grep -Eq 'OBJECT *:(ML-DSA-65|id-ml-dsa-65)$' || fail 'Invalid ML-DSA-65 release public key'
 install -d -m 0755 -o root -g root /etc/qsvc/native/release-keys
 install -m 0644 -o root -g root "$release_keys_src/Ed25519.pub" "$release_keys_src/ML-DSA-65.pub" /etc/qsvc/native/release-keys/
fi
# Seed signed desktop update feed if the release included a signed desktop-manifest.
if [[ -f "$release/clients/desktop-manifest.json" && -f "$release/clients/desktop-manifest.ed25519.sig" && -f "$release/clients/desktop-manifest.ml-dsa-65.sig" && -d /etc/qsvc/native/release-keys ]]; then
 install -m 0644 -o root -g root "$release/clients/desktop-manifest.json" "$release/clients/desktop-manifest.ed25519.sig" "$release/clients/desktop-manifest.ml-dsa-65.sig" /opt/qsvc-native/updates/desktop/
 python3 - "$release/clients/desktop-manifest.json" /opt/qsvc-native/updates/desktop /opt/qsvc-native/downloads <<'PYDESK'
import json, shutil, sys
from pathlib import Path
manifest = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
ver = manifest.get('version')
if ver:
    ver_dir = Path(sys.argv[2]) / ver
    ver_dir.mkdir(parents=True, exist_ok=True)
    for art in manifest.get('artifacts', []):
        src = Path(sys.argv[3]) / art['filename']
        if src.is_file():
            shutil.copy2(str(src), str(ver_dir / art['filename']))
            (ver_dir / art['filename']).chmod(0o644)
PYDESK
fi
if [[ $mode == local ]]; then
 command -v pg_isready >/dev/null && command -v redis-server >/dev/null || fail 'Local mode requires native PostgreSQL and Redis packages'
 if [[ $family == el9 && ! -e /var/lib/pgsql/data/PG_VERSION ]] && ! systemctl is-active --quiet postgresql; then
  postgresql-setup --initdb
  # Only change HBA on a new cluster. Leave existing databases and roles untouched.
  sed -i '1ihost qsvc_native qsvc_native_auth,qsvc_native_meeting 127.0.0.1/32 scram-sha-256' /var/lib/pgsql/data/pg_hba.conf
  if command -v restorecon >/dev/null; then restorecon /var/lib/pgsql/data/pg_hba.conf; fi
 fi
 systemctl enable --now postgresql "$redis_service"
 timeout 60 bash -c 'until runuser -u postgres -- pg_isready -q; do sleep 1; done' || fail 'PostgreSQL did not start'

 extensions=$(runuser -u postgres -- psql -XAtqc "SELECT count(*) FROM pg_available_extensions WHERE name IN ('uuid-ossp','pgcrypto')")
 [[ $extensions == 2 ]] || fail 'Install the PostgreSQL contrib package providing uuid-ossp and pgcrypto before creating the database'
 # Never claim or overwrite an existing database or login.
 exists=$(runuser -u postgres -- psql -XAtqc "SELECT EXISTS(SELECT FROM pg_database WHERE datname='qsvc_native') OR EXISTS(SELECT FROM pg_roles WHERE rolname IN ('qsvc_native_auth','qsvc_native_meeting'))")
 [[ $exists == f ]] || fail 'Dedicated local database/roles already exist; nothing will be overwritten'
 auth_pw=$(openssl rand -hex 32); meeting_pw=$(openssl rand -hex 32)
 runuser -u postgres -- createdb qsvc_native
 # Existing migration runner needs role-provisioning privileges; run locally as postgres only during explicit setup.
 export MIGRATION_DATABASE_URL='postgresql://postgres@localhost/qsvc_native?host=/var/run/postgresql'
 export POSTGRES_SSL=disable
 # Root-owned release is readable to postgres; no passwords or answers passed through shell interpolation.
 runuser --preserve-environment -u postgres -- "$node_bin" "$release/db/migrate.js"
 {
  printf '\\set auth_pw %s\n\\set meeting_pw %s\n' "$auth_pw" "$meeting_pw"
  cat <<'SQL'
SET password_encryption='scram-sha-256';
CREATE ROLE qsvc_native_auth LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'auth_pw';
CREATE ROLE qsvc_native_meeting LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'meeting_pw';
GRANT qsvc_auth_service TO qsvc_native_auth;
GRANT qsvc_meeting_service TO qsvc_native_meeting;
SQL
 } | runuser -u postgres -- psql -X -1 -f - -d qsvc_native -v ON_ERROR_STOP=1
 AUTH_DATABASE_URL="postgresql://qsvc_native_auth:$auth_pw@127.0.0.1:5432/qsvc_native"
 MEETING_DATABASE_URL="postgresql://qsvc_native_meeting:$meeting_pw@127.0.0.1:5432/qsvc_native"
 REDIS_URL=redis://127.0.0.1:6379; REDIS_HOST=127.0.0.1; REDIS_PORT=6379
else
 [[ -n ${AUTH_DATABASE_URL:-} && -n ${MEETING_DATABASE_URL:-} && -n ${REDIS_URL:-} && -n ${REDIS_HOST:-} ]] || fail 'Existing mode requires auth/meeting PostgreSQL URLs and Redis URL/host'
 if [[ ${QSVC_APPLY_MIGRATIONS:-no} == yes ]]; then
  [[ -n ${MIGRATION_DATABASE_URL:-} ]] || fail 'Supply a separate migration-owner URL after backing up the database'
  "$node_bin" "$release/db/migrate.js"
 fi
fi
export AUTH_DATABASE_URL MEETING_DATABASE_URL REDIS_URL
# Reuse the app TLS database configuration and verify both independent service logins.
NODE_PATH="$release/node_modules" "$node_bin" - "$release" <<'JS'
const root=process.argv[2],{Pool}=require(root+'/node_modules/pg'),{databaseConfig}=require(root+'/shared/database.cjs');
(async()=>{for(const key of ['AUTH_DATABASE_URL','MEETING_DATABASE_URL']){const p=new Pool(databaseConfig({...process.env,DATABASE_URL:process.env[key]}));try{const r=await p.query('SELECT rolsuper,rolbypassrls,rolcreaterole FROM pg_roles WHERE rolname=current_user');if(!r.rows.length||Object.values(r.rows[0]).some(Boolean))throw Error('Runtime DB role has elevated privileges');await p.query('SELECT id FROM public.users LIMIT 0');}finally{await p.end();}}})().catch(e=>{console.error('Database preflight failed:',e.message);process.exit(1)});
JS
NODE_PATH="$release/node_modules" "$node_bin" - "$release" <<'JSREDIS'
const Redis=require(process.argv[2]+'/node_modules/ioredis');const r=new Redis(process.env.REDIS_URL,{lazyConnect:true,connectTimeout:5000,maxRetriesPerRequest:0,retryStrategy:()=>null});r.on('error',()=>{});(async()=>{try{await r.connect();await r.ping();}finally{r.disconnect();}})().catch(()=>{console.error('Redis preflight failed; check endpoint and credentials');process.exit(1)});
JSREDIS
if [[ -n ${QSVC_ADMIN_EMAIL:-} ]]; then
 export QSVC_ADMIN_EMAIL QSVC_ADMIN_PASSWORD="$admin_password" QSVC_DB_URL="$MIGRATION_DATABASE_URL"
 if [[ $mode == local ]]; then
  runuser --preserve-environment -u postgres -- "$node_bin" "$release/native-linux/create-admin.cjs"
 else
  "$node_bin" "$release/native-linux/create-admin.cjs"
 fi
 unset admin_password QSVC_ADMIN_PASSWORD QSVC_DB_URL
fi
unset MIGRATION_DATABASE_URL
# Store only runtime values, never migration-owner credentials.
install -d -m 0750 -o root -g qsvc-native /etc/qsvc/native
install -m 0640 -o root -g qsvc-native "$QSVC_TLS_CERT" /etc/qsvc/native/fullchain.pem
install -m 0640 -o root -g qsvc-native "$QSVC_TLS_KEY" /etc/qsvc/native/key.pem
if [[ -n ${QSVC_TLS_CA:-} ]]; then
 install -m 0644 "$QSVC_TLS_CA" /etc/qsvc/native/health-ca.pem
 if [[ ${QSVC_TLS_MODE:-} == internal ]]; then
  install -m 0644 "$QSVC_TLS_CA" /opt/qsvc-native/downloads/QS-VC-Root-CA.crt
 fi
fi
printf '%s %s\n' "$QSVC_DOMAIN" "$QSVC_HTTPS_PORT" >/etc/qsvc/native/site
ip -4 route show default 2>/dev/null | awk '$2=="via" && !found {print $3;found=1}' >/etc/qsvc/native/router-ip || :
if [[ -n ${POSTGRES_CA_FILE:-} ]]; then
 install -m 0640 -o root -g qsvc-native "$POSTGRES_CA_FILE" /etc/qsvc/native/database-ca.pem
 POSTGRES_CA_FILE=/etc/qsvc/native/database-ca.pem
fi
export QSVC_SITE_ORIGIN SFU_ANNOUNCED_IP REDIS_HOST REDIS_PORT POSTGRES_CA_FILE
python3 - <<'PY'
import os,secrets
from pathlib import Path
keys=['QSVC_ADMIN_EMAILS','AUTH_DATABASE_URL','MEETING_DATABASE_URL','REDIS_URL','REDIS_HOST','REDIS_PORT','POSTGRES_SSL','POSTGRES_CA_FILE','SFU_ANNOUNCED_IP','TURN_SERVERS','TURN_SECRET','STUN_SERVERS','TURN_USERNAME','TURN_PASSWORD','RECORDING_BUCKET','AWS_REGION','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY',
      'QSVC_SSO_ENABLED','QSVC_SSO_DEFAULT_DOMAIN','QSVC_SSO_WEB_URL','QSVC_SSO_AUTH_URL','QSVC_SSO_IDP_HOSTS',
      'QSVC_KEYCLOAK_ISSUER','QSVC_KEYCLOAK_INTERNAL_URL','QSVC_KEYCLOAK_CLIENT_ID','QSVC_KEYCLOAK_CLIENT_SECRET',
      'QSVC_KEYCLOAK_ADMIN_CLIENT_ID','QSVC_KEYCLOAK_ADMIN_CLIENT_SECRET']
env={k:os.environ[k] for k in keys if os.environ.get(k)}
if os.environ.get('QSVC_TEST_MODE') == 'yes':
    env['SFU_NUM_WORKERS'] = '1'
env.update(NODE_ENV='production',QSVC_DEPLOYMENT='onprem',HOST='127.0.0.1',SFU_CONTROL_HOST='127.0.0.1',CORS_ORIGINS=os.environ['QSVC_SITE_ORIGIN'],WEB_URL=os.environ['QSVC_SITE_ORIGIN'],QSVC_PUBLIC_URL=os.environ['QSVC_SITE_ORIGIN'],SFU_INTERNAL_URL='http://127.0.0.1:4000',AUTH_INTERNAL_URL='http://127.0.0.1:4002',MEETING_INTERNAL_URL='http://127.0.0.1:4003')
env.update(QSVC_ONPREM_EXPOSURE=os.environ['QSVC_EXPOSURE'],QSVC_PUBLIC_MEETING_ORIGIN=os.environ['QSVC_SITE_ORIGIN'] if os.environ['QSVC_EXPOSURE']=='public' else '')
airgap = os.environ.get('QSVC_AIRGAP_MODE', 'no') == 'yes'
if airgap:
    env.update(
        QSVC_AIRGAP_MODE='true',
        QSVC_OUTBOUND_DISABLED='true',
        QSVC_ONPREM_SMTP_ENABLED='false',
        QSVC_TELEMETRY_ENABLED='false',
        UPDATE_FEED_MODE='local-only',
        STUN_SERVERS='',
    )
env.setdefault('TURN_SECRET',secrets.token_hex(48))
for platform, filename in [('WINDOWS','Windows-x64'),('MACOS_ARM64','macOS-arm64'),('MACOS_X64','macOS-x64'),('LINUX_X64','Linux-x64')]:
 if Path('clients',f'QS-VC-{filename}.zip').is_file():
  env[f'ENTERPRISE_{platform}_INSTALLER']=f'/opt/qsvc-native/current/clients/QS-VC-{filename}.zip'
for k in ['JWT_SECRET','SFU_CONTROL_TOKEN','INTERNAL_AUTH_SECRET','MEETING_POLICY_SECRET','INVITATION_SECRET','TURN_ACCESS_SECRET']:env[k]=secrets.token_hex(48)
# systemd EnvironmentFile uses quoted values, not shell evaluation.
def quote(v):
 if '\n' in v or '\r' in v or '\x00' in v:raise ValueError('Multiline environment value')
 return '"'+v.replace('\\','\\\\').replace('"','\\"')+'"'
Path('/etc/qsvc/native/service.env').write_text(''.join(k+'='+quote(v)+'\n' for k,v in env.items()))
PY
chown root:qsvc-native /etc/qsvc/native/service.env; chmod 0640 /etc/qsvc/native/service.env
chown qsvc-native:qsvc-native /var/lib/qsvc-native
[[ -d /var/lib/qsvc ]] || install -d -m 0755 /var/lib/qsvc
install -d -m 0755 /var/lib/qsvc/onprem-trial
runuser -u qsvc-native -- test -x /var/lib/qsvc/onprem-trial || fail 'Permit qsvc-native to traverse /var/lib/qsvc/onprem-trial'
python3 - <<'PYTRIAL'
import os,time,uuid
from pathlib import Path
p=Path('/var/lib/qsvc/onprem-trial')
if p.is_symlink() or p.stat().st_uid!=0 or p.stat().st_mode & 0o022:raise SystemExit('Unsafe trial state directory')
for name,value in [('installed-at',str(time.time_ns()//1000000)),('installation-id',str(uuid.uuid4()))]:
 f=p/name
 if f.exists():
  if f.is_symlink() or not f.is_file() or f.stat().st_uid!=0:raise SystemExit('Invalid trial state file')
  f.chmod(0o644)
  continue
 fd=os.open(f,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o644)
 os.fchmod(fd,0o644)
 with os.fdopen(fd,'w') as stream:stream.write(value+'\n')
PYTRIAL
ln -s "$release" /opt/qsvc-native/current
python3 - "$version" "$(cat "$release/TARGET")" "$QSVC_AIRGAP_MODE" "$QSVC_UPDATE_CHANNEL" <<'PYMETA'
import json, sys
from datetime import datetime, timezone
from pathlib import Path
ver, target, airgap_raw, channel = sys.argv[1:5]
airgap = airgap_raw == 'yes'
now = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
Path('/etc/qsvc/native/airgap.json').write_text(json.dumps({
    'schema': 1,
    'airgapMode': airgap,
    'outboundDisabled': airgap,
    'configuredAt': now,
}, indent=2, sort_keys=True) + '\n', encoding='utf-8')
Path('/etc/qsvc/native/update-policy.json').write_text(json.dumps({
    'schema': 1,
    'channel': channel,
    'allowDowngrade': False,
    'requireDualSignature': True,
    'signatureAlgorithms': ['Ed25519', 'ML-DSA-65'],
    'desktopFeedPath': '/updates/desktop/desktop-manifest.json',
}, indent=2, sort_keys=True) + '\n', encoding='utf-8')
Path('/etc/qsvc/native/installed-manifest.json').write_text(json.dumps({
    'schema': 1,
    'version': ver,
    'target': target,
    'currentRelease': ver,
    'previousRelease': None,
    'patchLevel': 0,
    'appliedPatches': [],
    'updatedAt': now,
}, indent=2, sort_keys=True) + '\n', encoding='utf-8')
PYMETA
chmod 0644 /etc/qsvc/native/airgap.json /etc/qsvc/native/update-policy.json /etc/qsvc/native/installed-manifest.json
python3 "$release/native-linux/update_engine.py" write-status
dependencies=network-online.target
if [[ $mode == local ]]; then dependencies+=" postgresql.service $redis_service.service"; fi
for service in sfu signaling auth meeting recording; do
 cat >"/etc/systemd/system/qsvc-native-$service.service" <<UNIT
[Unit]
Description=QS-VC native $service
After=$dependencies
Wants=$dependencies
[Service]
User=qsvc-native
Group=qsvc-native
WorkingDirectory=/opt/qsvc-native/current/services/$service
EnvironmentFile=/etc/qsvc/native/service.env
Environment=QSVC_TRIAL_DIR=/var/lib/qsvc/onprem-trial
$( [[ $service == sfu || $service == signaling ]] && echo 'Environment=NODE_OPTIONS=--require=/opt/qsvc-native/current/trial/stop-at-expiry.cjs' )
$( [[ $service == recording ]] && printf '%s\n' 'StateDirectory=qsvc-native/recordings' 'StateDirectoryMode=0700' 'Environment=RECORDING_LOCAL_DIR=/var/lib/qsvc-native/recordings' )
ExecStart=$node_bin /opt/qsvc-native/current/services/$service/dist/index.js
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/qsvc-native
UMask=0027
[Install]
WantedBy=multi-user.target
UNIT
done
cat > /etc/qsvc/native/Caddyfile <<CADDY
{
 admin off
 auto_https disable_redirects
 $(if [[ $QSVC_SITE_IP == true ]]; then echo "default_sni $QSVC_DOMAIN"; fi)
}
$QSVC_SITE_ORIGIN {
 tls /etc/qsvc/native/fullchain.pem /etc/qsvc/native/key.pem
 encode gzip zstd
 forward_auth 127.0.0.1:4010 {
  uri /check
 }
 route {
 $admin_guard
 handle /health {
  respond "QS-VC intranet gateway" 200
 }
 handle /api/onprem/trial {
  header Cache-Control no-store
  respond 204
 }
 redir /downloads /downloads/ 308
 handle_path /downloads/* {
  root * /opt/qsvc-native/downloads
  file_server browse
 }
 handle /api/onprem/updates/status {
  header Cache-Control no-store
  header X-Content-Type-Options nosniff
  header Content-Type application/json
  rewrite * /status.json
  root * /opt/qsvc-native/updates
  file_server
 }
 handle_path /updates/desktop/* {
  header X-Content-Type-Options nosniff
  @manifest path *.json *.sig
  header @manifest Cache-Control no-store
  root * /opt/qsvc-native/updates/desktop
  file_server
 }
 handle /api/auth/* {
  reverse_proxy 127.0.0.1:4002
 }
 @meetings {
     path /api/notifications /api/notifications/* /api/meetings /api/meetings/* /api/users/* /api/admin/*
     not path /api/admin/rooms /api/admin/rooms/* /api/admin/ai-insights
 }
 handle @meetings {
  reverse_proxy 127.0.0.1:4003
 }
 @recording path /api/recordings /api/recordings/* /api/live-streams/*
 handle @recording {
  reverse_proxy 127.0.0.1:4004
 }
 @signal path /ws /api/product-guide /api/contact-ai /api/admin/ai-insights /api/ice-servers /api/signaling-ticket /api/admin/rooms /api/admin/rooms/*
 handle @signal {
  reverse_proxy 127.0.0.1:4001 {
   header_up X-QSVC-Client-IP {http.request.remote.host}
  }
 }
 handle {
  root * /opt/qsvc-native/current/frontend/web/dist
  try_files {path} /index.html
  file_server
 }
 }
}
CADDY
# Dedicated Caddy service avoids overwriting an operator's existing Caddy configuration.
cat > /etc/systemd/system/qsvc-native-web.service <<UNIT
[Unit]
Description=QS-VC native HTTPS gateway
After=network-online.target
[Service]
User=qsvc-native
Group=qsvc-native
ExecStart=$(command -v caddy) run --config /etc/qsvc/native/Caddyfile --adapter caddyfile
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/qsvc-native
Environment=HOME=/var/lib/qsvc-native
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT
caddy fmt --overwrite /etc/qsvc/native/Caddyfile
chown root:qsvc-native /etc/qsvc/native/Caddyfile
chmod 0640 /etc/qsvc/native/Caddyfile
runuser -u qsvc-native -- caddy validate --config /etc/qsvc/native/Caddyfile --adapter caddyfile
install -m 0755 "$release/native-linux/qsvc-native" /usr/local/sbin/qsvc-native
ln -s /usr/local/sbin/qsvc-native /usr/local/sbin/qsvc
cat > /etc/systemd/system/qsvc-native-trial.service <<UNIT
[Unit]
Description=QS-VC native license gate
After=network-online.target
[Service]
User=qsvc-native
Group=qsvc-native
Environment=HOST=127.0.0.1
Environment=QSVC_TRIAL_DIR=/var/lib/qsvc/onprem-trial
ExecStart=$node_bin /opt/qsvc-native/current/trial/gateway.cjs
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT
if command -v restorecon >/dev/null; then
 restorecon -R /etc/qsvc/native /var/lib/qsvc/onprem-trial /etc/systemd/system/qsvc-native-*.service /usr/local/sbin/qsvc-native
fi
chmod 0644 /etc/systemd/system/qsvc-native-*.service
/usr/local/sbin/qsvc-native resume || fail 'Startup incomplete. Review sudo qsvc-native logs, then run sudo qsvc-native resume to reuse the installed data.'
echo "Native services installed. URL: $QSVC_SITE_ORIGIN"
echo "Installation ID: $(cat /var/lib/qsvc/onprem-trial/installation-id)"
echo 'Verify DNS, firewall, relay reachability and a two-person meeting from branch clients before handover.'
