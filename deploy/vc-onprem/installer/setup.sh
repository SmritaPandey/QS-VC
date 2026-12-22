#!/usr/bin/env bash
# QS-VC Server Setup — guided installer for the on-premises server (hub).
#
# Runs from the self-extracting qsvc-server-setup-<version>.run. Everything it needs is in
# this directory: the signed server package, a bundled OpenSSL 3.5 (to verify the ML-DSA-65
# signature on hosts whose OpenSSL cannot), docker-compose, and the release public keys.
#
#   sudo ./qsvc-server-setup-<version>.run                 # guided wizard
#   sudo ./qsvc-server-setup-<version>.run -- --silent --answers /root/qsvc-answers.env
#   sudo ./qsvc-server-setup-<version>.run -- --help
#
# Nothing here contacts the internet. Secrets are generated on this server and never printed.
set -Eeuo pipefail
umask 077

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$HERE/site-address.sh"
VERSION=$(cat "$HERE/VERSION" 2>/dev/null || echo unknown)
PREFIX=/opt/qsvc
ETC=/etc/qsvc
STATE=/var/lib/qsvc
STATE_FILE="$STATE/setup-state"
LOG=/var/log/qsvc-setup.log
PROJECT=qsvc
SILENT=false
STATUS_ONLY=false
ANSWERS=
OPERATOR_IP=
OPERATOR_HOST=
OPERATOR_PORT=
TOTAL_STEPS=12
STEP=0
LAST_STAGE=none
CURRENT_OP=starting

# ── Output, checkpoints and logging ──────────────────────────────────────────
mkdir -p "$(dirname "$LOG")"; : >>"$LOG"; chmod 600 "$LOG"
write_state() {
  mkdir -p "$STATE" 2>/dev/null || return 0
  chmod 755 "$STATE" 2>/dev/null || true
  local failed_op=${1:-}
  python3 - "$STATE_FILE" "$STEP" "$TOTAL_STEPS" "$LAST_STAGE" "$CURRENT_OP" "$failed_op" "$LOG" <<'PY' 2>/dev/null || true
import os, sys, tempfile
from datetime import datetime, timezone
target, step, total, last_stage, op, failed, log_path = sys.argv[1:]
lines = [
    f"VERSION={os.environ.get('VERSION', 'unknown')}",
    f"LAST_COMPLETED_STEP={step}/{total}",
    f"LAST_COMPLETED_STAGE={last_stage}",
    f"CURRENT_OPERATION={op}",
    f"FAILED_STAGE={failed}",
    f"UPDATED_AT={datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')}",
    f"LOG_PATH={log_path}",
]
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(target), prefix=".setup-state.")
try:
    os.write(fd, ("\n".join(lines) + "\n").encode())
    os.close(fd)
    os.chmod(tmp, 0o644)
    os.replace(tmp, target)
except Exception:
    try: os.close(fd)
    except Exception: pass
    try: os.unlink(tmp)
    except Exception: pass
PY
}
set_operation() { CURRENT_OP=$1; write_state ""; }
checkpoint() { LAST_STAGE=$1; CURRENT_OP=$1; write_state ""; }
log()  { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >>"$LOG"; }
say()  { printf '%s\n' "$*"; log "$*"; }
step() { STEP=$((STEP + 1)); CURRENT_OP=$1; local pct=$((STEP * 100 / TOTAL_STEPS)); printf '\n\033[1m[%2d/%d] %3d%%  %s\033[0m\n' "$STEP" "$TOTAL_STEPS" "$pct" "$*"; log "STEP $STEP/$TOTAL_STEPS $*"; write_state ""; }
ok()   { printf '   \033[32m✔\033[0m %s\n' "$*"; log "OK $*"; }
warn() { printf '   \033[33m▲\033[0m %s\n' "$*"; log "WARN $*"; }
fail() {
  local reason=$1 runtime_cmd=${DOCKER:-podman}
  write_state "$CURRENT_OP"
  printf '\n\033[31m✖ Setup stopped during "%s": %s\033[0m\n' "$CURRENT_OP" "$reason" >&2
  printf '   Last completed stage: %s\n' "$LAST_STAGE" >&2
  printf '   Next diagnostics:\n' >&2
  printf '     sudo tail -n 80 %s\n' "$LOG" >&2
  printf '     sudo systemctl status qsvc.service --no-pager\n' >&2
  printf '     sudo timeout 30s %s ps -a\n' "$runtime_cmd" >&2
  [[ -x /usr/local/sbin/qsvc ]] && printf '     sudo qsvc doctor\n' >&2
  log "FAIL ($CURRENT_OP) $reason"
  exit 1
}
trap 'fail "unexpected error at line $LINENO (see log)"' ERR

with_timeout() {
  local secs=$1; shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$secs" "$@"
  else
    "$@"
  fi
}
run_logged() {
  local max_secs=$1 label=$2; shift 2
  [[ ${1:-} == -- ]] && shift
  set_operation "$label"
  log "START (timeout ${max_secs}s): $label"
  "$@" >>"$LOG" 2>&1 &
  local cmd_pid=$! start_ts=$(date +%s) next_tick=10 elapsed timed_out=0 rc=0
  while kill -0 "$cmd_pid" 2>/dev/null; do
    sleep 1
    kill -0 "$cmd_pid" 2>/dev/null || break
    elapsed=$(( $(date +%s) - start_ts ))
    if (( max_secs > 0 && elapsed >= max_secs )); then
      timed_out=1
      log "TIMEOUT (${elapsed}s): $label"
      kill -TERM "$cmd_pid" 2>/dev/null || true
      sleep 2
      kill -KILL "$cmd_pid" 2>/dev/null || true
      break
    fi
    if (( elapsed >= next_tick )); then
      printf '   … still working (%ds): %s\n' "$elapsed" "$label"
      log "PROGRESS (${elapsed}s): $label"
      next_tick=$((next_tick + 15))
    fi
  done
  wait "$cmd_pid" 2>/dev/null || rc=$?
  elapsed=$(( $(date +%s) - start_ts ))
  if (( timed_out == 1 )); then
    return 124
  fi
  log "END (rc=$rc, ${elapsed}s): $label"
  return "$rc"
}

show_status() {
  printf '== QS-VC Server Setup Status ==\n'
  if [[ -f $STATE_FILE ]]; then
    cat "$STATE_FILE"
  else
    printf 'No setup state recorded yet at %s\n' "$STATE_FILE"
  fi
  if [[ -x /usr/local/sbin/qsvc ]]; then
    printf '\n== Service status ==\n'
    /usr/local/sbin/qsvc status || true
  fi
  if [[ -f $LOG ]]; then
    printf '\n== Recent setup log (%s) ==\n' "$LOG"
    tail -n 25 "$LOG" || true
  fi
}

usage() {
  cat <<EOF
QS-VC Server Setup $VERSION

Options (after "--" when running the .run file):
  --silent               No questions; read every answer from --answers
  --answers FILE         KEY=VALUE file (see answers.example.env in this package)
  --workspace IP HOST PORT  Use the operator launcher’s verified workspace settings
  --status               Show saved setup phase checkpoint, container status, and log tail
  --help                 Show this help

After installation, manage the server with:  qsvc status | doctor | logs | support-bundle
EOF
}

while (($#)); do
  case "$1" in
    --silent) SILENT=true ;;
    --answers) ANSWERS=${2:?--answers needs a file}; shift ;;
    --workspace) [[ $# -ge 4 ]] || fail "--workspace requires IP HOST PORT"
                 OPERATOR_IP=$2; OPERATOR_HOST=$3; OPERATOR_PORT=$4; shift 3 ;;
    --status) STATUS_ONLY=true ;;
    --help|-h) usage; exit 0 ;;
    *) fail "unknown option $1 (use --help)" ;;
  esac
  shift
done

if $STATUS_ONLY; then
  trap - ERR
  show_status
  exit 0
fi

# ── Wizard UI: whiptail when available, plain prompts otherwise ──────────────
UI=plain
if ! $SILENT && [[ -t 0 && -t 1 ]] && command -v whiptail >/dev/null 2>&1; then UI=whiptail; fi
TITLE="QS-VC Server Setup $VERSION"

ui_msg() {  # title text
  $SILENT && return 0
  if [[ $UI == whiptail ]]; then whiptail --title "$TITLE" --msgbox "$2" 20 76; else printf '\n== %s ==\n%s\n' "$1" "$2"; read -r -p 'Press Enter to continue… ' _ </dev/tty; fi
}
ui_yesno() {  # text -> 0 yes
  if [[ $UI == whiptail ]]; then whiptail --title "$TITLE" --yesno "$1" 20 76; return; fi
  local reply; read -r -p "$1 [y/N] " reply </dev/tty; [[ $reply =~ ^[Yy] ]]
}
ui_input() {  # var prompt default
  local value
  if [[ $UI == whiptail ]]; then value=$(whiptail --title "$TITLE" --inputbox "$2" 12 76 "$3" 3>&1 1>&2 2>&3) || fail "setup cancelled"
  else read -r -p "$2 [$3]: " value </dev/tty; value=${value:-$3}; fi
  printf -v "$1" '%s' "$value"
}
ui_password() {  # var prompt
  local a b
  while true; do
    if [[ $UI == whiptail ]]; then
      a=$(whiptail --title "$TITLE" --passwordbox "$2" 10 76 3>&1 1>&2 2>&3) || fail "setup cancelled"
      b=$(whiptail --title "$TITLE" --passwordbox "Type the password again" 10 76 3>&1 1>&2 2>&3) || fail "setup cancelled"
    else
      read -r -s -p "$2: " a </dev/tty; echo; read -r -s -p 'Type it again: ' b </dev/tty; echo
    fi
    [[ $a == "$b" ]] || { ui_msg "Password" "The two passwords do not match. Try again."; continue; }
    (( ${#a} >= 12 )) || { ui_msg "Password" "Use at least 12 characters."; continue; }
    break
  done
  printf -v "$1" '%s' "$a"
}
ui_menu() {  # var text default tag1 label1 tag2 label2 ...
  local var=$1 text=$2 def=$3; shift 3
  if [[ $UI == whiptail ]]; then
    local choice; choice=$(whiptail --title "$TITLE" --default-item "$def" --menu "$text" 18 76 6 "$@" 3>&1 1>&2 2>&3) || fail "setup cancelled"
    printf -v "$var" '%s' "$choice"; return
  fi
  printf '\n%s\n' "$text"; local tags=() i=1
  while (($#)); do printf '  %d) %s\n' "$i" "$2"; tags+=("$1"); shift 2; i=$((i + 1)); done
  local pick; read -r -p "Choose [default: $def]: " pick </dev/tty
  if [[ -z $pick ]]; then printf -v "$var" '%s' "$def"; else printf -v "$var" '%s' "${tags[$((pick - 1))]:-$def}"; fi
}

# ── Answers (silent mode or pre-filled defaults) ─────────────────────────────
if [[ -n $ANSWERS ]]; then
  [[ -f $ANSWERS && ! -L $ANSWERS ]] || fail "answers file not found: $ANSWERS"
  # Only simple KEY=VALUE lines for known keys are read; nothing is executed.
  while IFS='=' read -r key value; do
    [[ $key =~ ^QSVC_(ACCEPT_EULA|ORG_NAME|DOMAIN|HTTPS_PORT|SERVER_IP|SSO_DEFAULT_DOMAIN|ADMIN_NETWORKS|ADMIN_EMAIL|ADMIN_PASSWORD_FILE|TLS_MODE|TLS_CERT|TLS_KEY|TLS_CA|EXPOSURE|TRUST_FINGERPRINTS|OPEN_FIREWALL)$ ]] || continue
    value=${value%$'\r'}; value=${value#\"}; value=${value%\"}
    printf -v "$key" '%s' "$value"
  done < <(grep -E '^[A-Z_]+=' "$ANSWERS")
fi
if [[ -n $OPERATOR_IP ]]; then
  qsvc_site_address "$OPERATOR_IP" 443 && $QSVC_SITE_IP || fail "Invalid operator IPv4"
  qsvc_site_address "$OPERATOR_HOST" "$OPERATOR_PORT" || fail "Invalid operator workspace"
  [[ ${QSVC_SERVER_IP:-$OPERATOR_IP} == "$OPERATOR_IP" &&
     ${QSVC_DOMAIN:-$OPERATOR_HOST} == "$OPERATOR_HOST" &&
     ${QSVC_HTTPS_PORT:-$OPERATOR_PORT} == "$OPERATOR_PORT" ]] || fail "Operator and answers file disagree on workspace address or port"
  QSVC_SERVER_IP=$OPERATOR_IP; QSVC_DOMAIN=$OPERATOR_HOST; QSVC_HTTPS_PORT=$OPERATOR_PORT
fi
if $SILENT; then
  [[ ${QSVC_ACCEPT_EULA:-} == yes ]] || fail "silent mode needs QSVC_ACCEPT_EULA=yes in the answers file"
fi

[[ $(id -u) == 0 ]] || fail "run as root (sudo)"
[[ $(uname -s) == Linux ]] || fail "run setup on an existing Linux server or guest"
[[ $(uname -m) == x86_64 ]] || fail "this package is for x86-64 servers (found $(uname -m))"

OSSL="$HERE/bin/openssl"
export QSVC_OPENSSL="$OSSL"
COMPOSE_BIN="$HERE/bin/docker-compose"

clear 2>/dev/null || true
cat <<EOF
  ╔══════════════════════════════════════════════════════════════╗
  ║   QS-VC Server Setup  ·  version $VERSION
  ║   Quantum-safe video conferencing for your private network
  ╚══════════════════════════════════════════════════════════════╝
EOF
log "QS-VC Server Setup $VERSION started (ui=$UI silent=$SILENT)"

# ── 1. Licence agreement ─────────────────────────────────────────────────────
step "Licence agreement"
if ! $SILENT; then
  if [[ $UI == whiptail ]]; then whiptail --title "QS-VC End User Licence Agreement" --scrolltext --textbox "$HERE/EULA.txt" 22 78
  else ${PAGER:-more} "$HERE/EULA.txt" </dev/tty; fi
  ui_yesno "Do you accept the QS-VC End User Licence Agreement?" || fail "the licence agreement was not accepted"
fi
ok "Licence accepted"

# ── 2. Package authenticity ──────────────────────────────────────────────────
step "Verifying the signed server package"
"$OSSL" version >/dev/null 2>&1 || fail "bundled verifier cannot run on this system"
ED_FP=$("$OSSL" dgst -sha256 -r "$HERE/keys/Ed25519.pub" | cut -c1-64)
ML_FP=$("$OSSL" dgst -sha256 -r "$HERE/keys/ML-DSA-65.pub" | cut -c1-64)
FP_TEXT="Compare these release key fingerprints with the ones QS-VC sent you separately (email, letter or phone):

  Ed25519    ${ED_FP:0:16}…${ED_FP:48:16}
  ML-DSA-65  ${ML_FP:0:16}…${ML_FP:48:16}

Full values are in $LOG."
log "Ed25519 fingerprint $ED_FP"; log "ML-DSA-65 fingerprint $ML_FP"
if [[ -f $ETC/release-keys/Ed25519.pub && -f $ETC/release-keys/ML-DSA-65.pub ]]; then
  cmp -s "$HERE/keys/Ed25519.pub" "$ETC/release-keys/Ed25519.pub" &&
    cmp -s "$HERE/keys/ML-DSA-65.pub" "$ETC/release-keys/ML-DSA-65.pub" ||
    fail "installer signing keys differ from the installation's trusted keys"
fi
if $SILENT; then
  if [[ -n ${QSVC_TRUST_FINGERPRINTS:-} ]]; then
    [[ $QSVC_TRUST_FINGERPRINTS == "$ED_FP,$ML_FP" ]] || fail "release key fingerprints differ from QSVC_TRUST_FINGERPRINTS"
  else warn "QSVC_TRUST_FINGERPRINTS not set; fingerprints not compared (recorded in the log)"; fi
else
  ui_yesno "$FP_TEXT

Do the fingerprints match?" || fail "release key fingerprints not confirmed"
fi
WORK="$HERE/payload"; rm -rf "$WORK"; mkdir -p "$WORK"
python3 - "$HERE/QS-VC-On-prem-Installer.tar.gz" "$WORK" <<'PY' || fail "the server package archive is damaged"
import sys, tarfile
from pathlib import PurePosixPath
with tarfile.open(sys.argv[1], 'r:gz') as archive:
    members = archive.getmembers()
    seen = set()
    for member in members:
        path = PurePosixPath(member.name)
        if (path.is_absolute() or '..' in path.parts or path in seen
                or not (member.isfile() or member.isdir())
                or (not path.parts and not member.isdir())):
            raise SystemExit('unsupported archive entry')
        seen.add(path)
    archive.extractall(sys.argv[2], members=members, filter='data') if hasattr(tarfile, 'data_filter') else archive.extractall(sys.argv[2], members=members)
PY
run_logged 120 "Verifying package signatures and manifest" -- bash "$HERE/verify.sh" "$WORK" "$HERE/keys/Ed25519.pub" "$HERE/keys/ML-DSA-65.pub" \
  || fail "signature or file check failed: do not install this package; contact QS-VC"
[[ -f $WORK/db/migrate.js ]] || fail "this package lacks the database upgrade runner; obtain the matching signed release"
ok "Both signatures (Ed25519 and ML-DSA-65) and all $(python3 -c 'import json,sys;print(len(json.load(open(sys.argv[1]))["sha256"]))' "$WORK/manifest.json") files verified"
checkpoint "package-verified"

# ── 3. System check ──────────────────────────────────────────────────────────
step "Checking this server"
. /etc/os-release 2>/dev/null || true
OS_ID=${ID:-unknown}; OS_VER=${VERSION_ID:-?}
case "$OS_ID:${OS_VER%%.*}" in
  rocky:9|rhel:9) ok "Operating system: ${PRETTY_NAME:-$OS_ID $OS_VER}" ;;
  *)
    [[ -s "$ETC/runtime" && -s "$ETC/qsvc.env" ]] || fail "new installations require Rocky Linux 9 or RHEL 9"
    warn "Existing installation on ${PRETTY_NAME:-$OS_ID $OS_VER}; confirm migration and rollback with support before proceeding"
    ;;
esac
CPUS=$(nproc); MEM_GB=$(( $(awk '/MemTotal/ {print $2}' /proc/meminfo) / 1024 / 1024 ))
mkdir -p "$PREFIX"; DISK_GB=$(df -Pk "$PREFIX" | awk 'NR==2 {print int($4/1024/1024)}')
(( CPUS >= 4 )) && ok "CPU: $CPUS cores" || warn "CPU: $CPUS cores (8 recommended for 50 users)"
(( MEM_GB >= 7 )) && ok "Memory: ${MEM_GB} GB" || fail "memory ${MEM_GB} GB is below the 8 GB minimum"
MIN_DISK=${QSVC_MIN_DISK_GB:-30}   # lab override only; production needs 30 GB+
(( DISK_GB >= MIN_DISK )) && ok "Free disk for $PREFIX: ${DISK_GB} GB" || fail "only ${DISK_GB} GB free for $PREFIX (30 GB minimum)"
# Keep existing installations on their recorded engine; new hosts use Podman.
RUNTIME=podman
if [[ -f "$ETC/runtime" ]]; then
  recorded_runtime=$(sed -n 's/^RUNTIME=//p' "$ETC/runtime")
  case "$recorded_runtime" in
    docker|podman) RUNTIME=$recorded_runtime ;;
    *) fail "unrecognised installed container runtime; contact support before upgrading" ;;
  esac
fi
if command -v timedatectl >/dev/null && [[ $(timedatectl show -p NTPSynchronized --value 2>/dev/null) == yes ]]; then ok "Clock is synchronised (NTP)"
else warn "Clock is not NTP-synchronised; sign-in and the 14-day period depend on correct time"; fi
SELINUX=$(getenforce 2>/dev/null || echo Disabled); ok "SELinux: $SELINUX"

# ── 4. Container runtime ─────────────────────────────────────────────────────
step "Preparing the container runtime"
if [[ $RUNTIME == docker ]]; then
  command -v docker >/dev/null && docker info >/dev/null 2>&1 || fail "this existing installation uses Docker; restore its Docker service before upgrading (automatic runtime migration is not supported)"
elif command -v podman >/dev/null; then :
elif [[ -d $HERE/rpms && $OS_ID =~ ^(rocky|rhel|almalinux|ol)$ ]]; then
  run_logged 600 "Installing bundled Podman RPM packages" -- dnf -y --disablerepo='*' install "$HERE"/rpms/*.rpm || fail "could not install the bundled Podman packages"
  RUNTIME=podman
elif command -v dnf >/dev/null; then
  run_logged 600 "Installing Podman via dnf" -- dnf -y install podman || fail "Podman is not installed and your package repository could not provide it (install podman, then run setup again)"
  RUNTIME=podman
elif command -v apt-get >/dev/null; then
  run_logged 600 "Installing Podman via apt-get" -- apt-get install -y podman || fail "install Podman, then run setup again"
  RUNTIME=podman
else fail "install Podman 4.9+, then run setup again"; fi
if [[ $RUNTIME == podman ]]; then
  run_logged 60 "Starting Podman API socket" -- systemctl enable --now podman.socket || fail "could not start the Podman API socket"
  export DOCKER_HOST=unix:///run/podman/podman.sock
  ok "Podman $(podman --version | awk '{print $3}') with Docker-compatible API"
else
  ok "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null)"
fi
install -m 0755 "$COMPOSE_BIN" /usr/local/libexec/qsvc-compose 2>/dev/null || { mkdir -p /usr/local/libexec; install -m 0755 "$COMPOSE_BIN" /usr/local/libexec/qsvc-compose; }
ok "QS-VC Compose client $(/usr/local/libexec/qsvc-compose version --short) (no Docker daemon required with Podman)"
checkpoint "runtime-ready"

# ── 5. Organisation details ──────────────────────────────────────────────────
step "Organisation details"
DEF_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i=1;i<NF;i++) if ($i=="src") print $(i+1)}' | head -1 || true)
DEF_IP=${DEF_IP:-$(hostname -I 2>/dev/null | awk '{print $1}')}
saved_domain=$(sed -n 's/^DOMAIN=//p' "$ETC/qsvc.env" 2>/dev/null || true)
saved_port=$(sed -n 's/^QSVC_HTTPS_PORT=//p' "$ETC/qsvc.env" 2>/dev/null || true)
saved_ip=$(sed -n 's/^SFU_ANNOUNCED_IP=//p' "$ETC/qsvc.env" 2>/dev/null || true)
saved_sso_domain=$(sed -n 's/^QSVC_SSO_DEFAULT_DOMAIN=//p' "$ETC/qsvc.env" 2>/dev/null || true)
QSVC_EXPOSURE=${QSVC_EXPOSURE:-$(cat "$ETC/exposure" 2>/dev/null || printf private)}
QSVC_ADMIN_NETWORKS=${QSVC_ADMIN_NETWORKS-$(cat "$ETC/admin-networks" 2>/dev/null || true)}
if ! $SILENT; then
  ui_menu QSVC_EXPOSURE "How staff will reach QS-VC" "$QSVC_EXPOSURE" \
    private "Intranet or organisation VPN" \
    public "Intranet and internet via the organisation edge"
  if [[ $QSVC_EXPOSURE == public ]]; then
    ui_input QSVC_ADMIN_NETWORKS "Private LAN/VPN administration CIDRs, separated by spaces" "$QSVC_ADMIN_NETWORKS"
  fi
  ui_input QSVC_ORG_NAME "Organisation name" "${QSVC_ORG_NAME:-}"
  if [[ -z $OPERATOR_IP ]]; then
    ui_input QSVC_SERVER_IP "Server IPv4 address reachable from staff networks" "${QSVC_SERVER_IP:-${saved_ip:-$DEF_IP}}"
    if [[ $QSVC_EXPOSURE == public ]]; then
      ui_input QSVC_DOMAIN "One DNS name for LAN and internet, e.g. meet.example.org" "${QSVC_DOMAIN:-$saved_domain}"
    else
      ui_input QSVC_DOMAIN "Meeting DNS name or reachable server IPv4" "${QSVC_DOMAIN:-${saved_domain:-$QSVC_SERVER_IP}}"
    fi
    ui_input QSVC_HTTPS_PORT "HTTPS port (443 is standard; choose a free port on a shared server)" "${QSVC_HTTPS_PORT:-${saved_port:-443}}"
  else
    ok "Operator workspace: https://$OPERATOR_HOST:$OPERATOR_PORT on $OPERATOR_IP"
  fi
  ui_input QSVC_ADMIN_EMAIL "First administrator email" "${QSVC_ADMIN_EMAIL:-}"
  ui_password ADMIN_PASSWORD "Password for the first administrator (at least 12 characters)"
  if [[ $QSVC_EXPOSURE == public ]]; then
    QSVC_TLS_MODE=organisation
  else
    ui_menu QSVC_TLS_MODE "Server certificate (HTTPS)" "${QSVC_TLS_MODE:-internal}" \
      organisation "Use our organisation's certificate (recommended)" \
      internal "Create a QS-VC internal certificate authority"
  fi
  if [[ $QSVC_TLS_MODE == organisation ]]; then
    ui_input QSVC_TLS_CERT "Path to the certificate file (PEM, full chain)" "${QSVC_TLS_CERT:-}"
    ui_input QSVC_TLS_KEY "Path to the private key file (PEM)" "${QSVC_TLS_KEY:-}"
    ui_input QSVC_TLS_CA "Root CA bundle path for private PKI (leave empty for system trust)" "${QSVC_TLS_CA:-}"
  fi
else
  [[ -n ${QSVC_ADMIN_PASSWORD_FILE:-} && -f $QSVC_ADMIN_PASSWORD_FILE ]] || fail "silent mode needs QSVC_ADMIN_PASSWORD_FILE"
  ADMIN_PASSWORD=$(head -n1 "$QSVC_ADMIN_PASSWORD_FILE"); QSVC_TLS_MODE=${QSVC_TLS_MODE:-internal}
fi
QSVC_SERVER_IP=${QSVC_SERVER_IP:-$saved_ip}
qsvc_site_address "$QSVC_SERVER_IP" 443 && $QSVC_SITE_IP || fail "invalid server IPv4 address"
QSVC_DOMAIN=${QSVC_DOMAIN-${saved_domain:-$QSVC_SERVER_IP}}
QSVC_DOMAIN=${QSVC_DOMAIN:-$QSVC_SERVER_IP}
QSVC_HTTPS_PORT=${QSVC_HTTPS_PORT:-${saved_port:-443}}
qsvc_site_address "$QSVC_DOMAIN" "$QSVC_HTTPS_PORT" || fail "use a valid DNS name or IPv4 and an HTTPS port from 1 to 65535"
SITE_ORIGIN=$QSVC_SITE_ORIGIN
SITE_IS_IP=$QSVC_SITE_IP
QSVC_SSO_DEFAULT_DOMAIN=${QSVC_SSO_DEFAULT_DOMAIN-$saved_sso_domain}
if [[ -n $QSVC_SSO_DEFAULT_DOMAIN ]]; then
  qsvc_site_address "$QSVC_SSO_DEFAULT_DOMAIN" 443 && [[ $QSVC_SITE_IP == false && $QSVC_SSO_DEFAULT_DOMAIN == *.* ]] \
    || fail "QSVC_SSO_DEFAULT_DOMAIN must be the verified organisation email domain"
fi
if $SITE_IS_IP && [[ $QSVC_DOMAIN != "$QSVC_SERVER_IP" ]]; then
  fail "for IPv4-only access, the meeting address must match the server IPv4 address"
fi
[[ $QSVC_HTTPS_PORT != 80 && $QSVC_HTTPS_PORT != 3478 ]] || fail "the HTTPS port cannot be 80 or 3478"
PORTS_TCP="$QSVC_HTTPS_PORT 3478"
[[ $QSVC_HTTPS_PORT != 443 ]] || PORTS_TCP="80 $PORTS_TCP"
for p in $PORTS_TCP; do
  if ss -Hltn "sport = :$p" 2>/dev/null | grep -q .; then
    service=qsvc-caddy
    [[ $p != 3478 ]] || service=qsvc-coturn
    "$RUNTIME" port "$service" 2>/dev/null | grep -Eq ":$p$" || fail "TCP port $p is already in use by another program"
  fi
done
ok "TCP port check: $PORTS_TCP"
[[ ${QSVC_ADMIN_EMAIL:-} =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || fail "invalid administrator email"
(( ${#ADMIN_PASSWORD} >= 12 )) || fail "administrator password must have at least 12 characters"
QSVC_ADMIN_EMAIL=${QSVC_ADMIN_EMAIL,,}
case "$QSVC_EXPOSURE" in
  private|public) ;;
  *) fail "exposure must be private or public" ;;
esac
if [[ $QSVC_EXPOSURE == public && ( $SITE_IS_IP == true || $QSVC_DOMAIN != *.* ) ]]; then
  fail "internet access requires a DNS hostname"
fi
if [[ $QSVC_EXPOSURE == public && ( $QSVC_TLS_MODE != organisation || -n ${QSVC_TLS_CA:-} ) ]]; then
  fail "internet access requires an organisation certificate trusted by standard clients"
fi
PUBLIC_MEETING_ORIGIN=
if [[ $QSVC_EXPOSURE == public ]]; then
  PUBLIC_MEETING_ORIGIN=$SITE_ORIGIN
  QSVC_OPEN_FIREWALL=${QSVC_OPEN_FIREWALL:-no}
else
  QSVC_OPEN_FIREWALL=${QSVC_OPEN_FIREWALL:-yes}
fi
case "$QSVC_OPEN_FIREWALL" in
  yes|no) ;;
  *) fail "QSVC_OPEN_FIREWALL must be yes or no" ;;
esac
case "$QSVC_TLS_MODE" in
  internal|organisation) ;;
  *) fail "TLS mode must be internal or organisation" ;;
esac
if [[ $QSVC_TLS_MODE == organisation ]]; then
  [[ -z ${QSVC_TLS_CA:-} || -r $QSVC_TLS_CA ]] || fail "organisation CA bundle is unreadable"
  [[ -f ${QSVC_TLS_CERT:-} && -f ${QSVC_TLS_KEY:-} ]] || fail "certificate or key file not found"
  "$OSSL" x509 -in "$QSVC_TLS_CERT" -noout -checkend 604800 >/dev/null || fail "the certificate is invalid or expires within 7 days"
  CERT_PUB=$("$OSSL" x509 -in "$QSVC_TLS_CERT" -noout -pubkey | "$OSSL" dgst -sha256 -r | cut -c1-64)
  KEY_PUB=$("$OSSL" pkey -in "$QSVC_TLS_KEY" -pubout | "$OSSL" dgst -sha256 -r | cut -c1-64)
  [[ $CERT_PUB == "$KEY_PUB" ]] || fail "the private key does not match the certificate"
  cert_check=-checkhost
  [[ $SITE_IS_IP != true ]] || cert_check=-checkip
  "$OSSL" x509 -in "$QSVC_TLS_CERT" -noout "$cert_check" "$QSVC_DOMAIN" | grep -q 'does match' || fail "the certificate is not issued for $QSVC_DOMAIN"
fi
ok "$QSVC_ORG_NAME · $SITE_ORIGIN · $QSVC_SERVER_IP · admin $QSVC_ADMIN_EMAIL · TLS: $QSVC_TLS_MODE"

# ── 6. Install files and generate secrets ────────────────────────────────────
step "Installing files and generating secrets"
REL="$PREFIX/releases/$VERSION"
if [[ -d $REL ]]; then rm -rf "$REL.previous"; mv "$REL" "$REL.previous"; fi
mkdir -p "$PREFIX/releases" "$ETC/tls" "$STATE" "$PREFIX/downloads"
install -d -m 0755 "$STATE/postgres-init"
cp -a "$WORK" "$REL"; chmod -R go-w "$REL"; find "$REL" -type d -exec chmod 755 {} +; find "$REL" -type f -exec chmod a+r {} +
ln -sfn "$REL" "$PREFIX/current"
[[ -d $REL/clients ]] && cp -a "$REL/clients/." "$PREFIX/downloads/"
ENV="$ETC/qsvc.env"
rand() { "$OSSL" rand -hex "$1"; }
load_env() {  # read KEY=VALUE lines without executing anything
  local key value
  while IFS='=' read -r key value; do
    [[ $key =~ ^[A-Z][A-Z0-9_]*$ ]] || continue
    value=${value#\"}; value=${value%\"}; export "$key=$value"
  done <"$ENV"
}
QSVC_ORG_NAME=$(printf '%s' "${QSVC_ORG_NAME:-}" | tr -cd '[:alnum:] .,&()/-' | cut -c1-100)
if [[ -f $ENV ]] && grep -q '^POSTGRES_PASSWORD=.' "$ENV"; then
  ok "Keeping existing secrets from $ENV (repair/upgrade)"
  python3 - "$ENV" "$QSVC_DOMAIN" "$SITE_ORIGIN" "$QSVC_HTTPS_PORT" "$QSVC_SERVER_IP" "$QSVC_SSO_DEFAULT_DOMAIN" "$QSVC_TLS_MODE" <<'ENVUPDATE'
import os, sys, tempfile
from pathlib import Path
path = Path(sys.argv[1])
host, origin, port, ip, sso_domain, tls_mode = sys.argv[2:]
updates = dict(DOMAIN=host, QSVC_PUBLIC_URL=origin, WEB_URL=origin, QSVC_DEPLOYMENT="onprem", QSVC_HTTPS_PORT=port,
               SFU_ANNOUNCED_IP=ip, TURN_ALLOWED_SFU_IP=ip, QSVC_SSO_DEFAULT_DOMAIN=sso_domain, QSVC_TLS_MODE=tls_mode)
current = path.read_text().splitlines()
previous_ip = next((line.split("=", 1)[1] for line in current if line.startswith("SFU_ANNOUNCED_IP=")), None)
if previous_ip and previous_ip != ip and f"TURN_SERVERS=turn:{previous_ip}:3478" in current:
    updates["TURN_SERVERS"] = f"turn:{ip}:3478"
rows = [line for line in current if line.split("=", 1)[0] not in updates]
with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as staged:
    staged.write("\n".join(rows + [f"{key}={value}" for key, value in updates.items()]) + "\n")
os.replace(staged.name, path)
ENVUPDATE
  load_env
else
  [[ -f $ETC/session-signing.pem ]] || "$OSSL" genpkey -algorithm Ed25519 -out "$ETC/session-signing.pem"
  chmod 0644 "$ETC/session-signing.pem"   # read by the auth container user; directory is root-only
  cat >"$ENV" <<EOF
# QS-VC server configuration — generated $(date -u +%FT%TZ) by setup $VERSION. Root-only; never share.
QSVC_VERSION=$VERSION
QSVC_ORG_NAME="$QSVC_ORG_NAME"
DOMAIN=$QSVC_DOMAIN
QSVC_PUBLIC_URL=$SITE_ORIGIN
WEB_URL=$SITE_ORIGIN
QSVC_HTTPS_PORT=$QSVC_HTTPS_PORT
QSVC_SSO_DEFAULT_DOMAIN=$QSVC_SSO_DEFAULT_DOMAIN
QSVC_TLS_MODE=$QSVC_TLS_MODE
QSVC_DEPLOYMENT=onprem
QSVC_ADMIN_EMAILS=$QSVC_ADMIN_EMAIL
SFU_ANNOUNCED_IP=$QSVC_SERVER_IP
TURN_ALLOWED_SFU_IP=$QSVC_SERVER_IP
TURN_SERVERS=turn:$QSVC_SERVER_IP:3478
TURN_REALM=qsvc
TURN_SECRET=$(rand 32)
TURN_ACCESS_SECRET=$(rand 32)
SFU_CONTROL_TOKEN=$(rand 32)
INTERNAL_AUTH_SECRET=$(rand 32)
MEETING_POLICY_SECRET=$(rand 32)
INVITATION_SECRET=$(rand 32)
ORIGIN_AUTH_SECRET=$(rand 32)
POSTGRES_DB=qsvc
POSTGRES_USER=qsvc
POSTGRES_PASSWORD=$(rand 24)
AUTH_DB_USER=qs_auth_app
AUTH_DB_PASSWORD=$(rand 24)
MEETING_DB_USER=qs_meeting_app
MEETING_DB_PASSWORD=$(rand 24)
REDIS_PASSWORD=$(rand 24)
MINIO_ACCESS_KEY=qsvc$(rand 6)
MINIO_SECRET_KEY=$(rand 24)
SESSION_SIGNING_KEY_FILE=$ETC/session-signing.pem
JWT_EXPIRY=1h
PAYMENTS_ENABLED=false
QSVC_AI_GATEWAY_ENABLED=false
EOF
  chmod 600 "$ENV"
  load_env
fi
chmod 700 "$ETC"; chmod 755 "$ETC/tls"

# Site-specific Caddy configuration (the signed template stays untouched).
CADDY_SITE="$ETC/Caddyfile"
python3 - "$REL/config/Caddyfile.template" "$CADDY_SITE" "$SITE_ORIGIN" "$QSVC_HTTPS_PORT" "$QSVC_TLS_MODE" "$QSVC_EXPOSURE" "${QSVC_ADMIN_NETWORKS:-}" <<'PY'
import ipaddress
import sys
from pathlib import Path
src, dst, origin, port, mode, exposure, admin_networks = sys.argv[1:]
text = Path(src).read_text()
text = text.replace("{$QSVC_DOMAIN:meet.internal}", origin, 1)
options = []
if port != "443":
    options.append("auto_https disable_redirects")
host = origin.split("://", 1)[1].split(":", 1)[0]
if host.replace(".", "").isdigit():
    options.append("default_sni " + str(ipaddress.IPv4Address(host)))
if options:
    text = "{\n    " + "\n    ".join(options) + "\n}\n\n" + text
if mode == "organisation":
    if text.count("tls internal {") != 1:
        raise SystemExit("Caddy template changed: cannot apply the organisation certificate")
    text = text.replace("tls internal {", "tls /etc/qsvc-tls/fullchain.pem /etc/qsvc-tls/privkey.pem {", 1)
anchor = "    handle /health {"
if text.count(anchor) != 1:
    raise SystemExit("Caddy template changed: cannot add the downloads page")
downloads = """    # Branch app installers and the root certificate, served on the private network.
    handle_path /downloads/* {
        root * /srv/downloads
        file_server browse
    }
    redir /downloads /downloads/ 308

"""
text = text.replace(anchor, downloads + anchor, 1)
if exposure == "public":
    try:
        networks = [ipaddress.ip_network(value) for value in admin_networks.split()]
    except ValueError as error:
        raise SystemExit(f"Invalid QSVC_ADMIN_NETWORKS: {error}") from None
    private_networks = tuple(ipaddress.ip_network(block) for block in
                             ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"))
    if any(not any(network.version == private.version and network.subnet_of(private)
                   for private in private_networks) for network in networks):
        raise SystemExit("QSVC_ADMIN_NETWORKS must contain only private LAN/VPN CIDRs")
    allowed = " ".join(map(str, networks))
    exclusion = f"            not remote_ip {allowed}\n" if allowed else ""
    # Evaluate the direct-peer gate before any reverse proxy and ignore client-supplied forwarding headers.
    guard = """    route {
        @restrictedAdmin {
            path /admin /admin/* /workspace /workspace/* /enterprise /enterprise/* /organisation/* /api/auth/admin /api/auth/admin/* /api/auth/enterprise /api/auth/enterprise/* /api/auth/workspace /api/auth/workspace/* /api/auth/meeting-admins /api/auth/meeting-admins/* /api/auth/sso/connections /api/auth/sso/connections/* /api/meetings/admin /api/meetings/admin/* /api/admin/*
""" + exclusion + """        }
        respond @restrictedAdmin "Connect to the organisation network to open administration." 403
"""
    before, body = text.split("    handle /health {", 1)
    handlers, closing = ("    handle /health {" + body).rsplit("}", 1)
    text = before + guard + "".join("    " + line if line.strip() else line
                                    for line in handlers.splitlines(keepends=True)) + "    }\n}" + closing
Path(dst).write_text(text)
PY
chmod 644 "$CADDY_SITE"
if [[ $QSVC_TLS_MODE == organisation ]]; then
  install -m 0644 "$QSVC_TLS_CERT" "$ETC/tls/fullchain.pem"; install -m 0644 "$QSVC_TLS_KEY" "$ETC/tls/privkey.pem"
  if [[ -n ${QSVC_TLS_CA:-} ]]; then
    install -m 0644 "$QSVC_TLS_CA" "$ETC/tls/health-ca.pem"
  else
    rm -f "$ETC/tls/health-ca.pem"
  fi
  rm -f "$PREFIX/downloads/QS-VC-Root-CA.crt"
fi
HTTPS_PORT_OVERRIDE=
if [[ $QSVC_HTTPS_PORT != 443 ]]; then
  HTTPS_PORT_OVERRIDE="    ports: !override [\"$QSVC_HTTPS_PORT:$QSVC_HTTPS_PORT\"]"
fi
cat >"$ETC/compose.site.yml" <<EOF
# Site overrides written by QS-VC Server Setup. Re-running setup regenerates this file.
services:
  postgres:
    volumes:
      - $STATE/postgres-init:/docker-entrypoint-initdb.d:ro
  caddy:
$HTTPS_PORT_OVERRIDE
    volumes:
      - $CADDY_SITE:/etc/caddy/Caddyfile:ro
      - $ETC/tls:/etc/qsvc-tls:ro
      - $PREFIX/downloads:/srv/downloads:ro
  sfu:
    environment:
      CORS_ORIGINS: "$SITE_ORIGIN"
  auth:
    environment:
      WEB_URL: "$SITE_ORIGIN"
      QSVC_DEPLOYMENT: "onprem"
      CORS_ORIGINS: "$SITE_ORIGIN"
      QSVC_PUBLIC_URL: "$SITE_ORIGIN"
      QSVC_SSO_DEFAULT_DOMAIN: "\${QSVC_SSO_DEFAULT_DOMAIN:-}"
      QSVC_ONPREM_EXPOSURE: "$QSVC_EXPOSURE"
      QSVC_PUBLIC_MEETING_ORIGIN: "$PUBLIC_MEETING_ORIGIN"
    volumes:
      - $PREFIX/downloads:/opt/qsvc/installers:ro
  signaling:
    environment:
      QSVC_DEPLOYMENT: "onprem"
      CORS_ORIGINS: "$SITE_ORIGIN"
  recording:
    environment:
      CORS_ORIGINS: "$SITE_ORIGIN"
  meeting:
    environment:
      QSVC_DEPLOYMENT: "onprem"
      CORS_ORIGINS: "$SITE_ORIGIN"
      WEB_URL: "$SITE_ORIGIN"
      # Signaling runs as its own service; do not start the copy bundled in the meeting image.
      SIGNALING_DIST: ""
EOF
chmod 644 "$ETC/compose.site.yml"
install -m 0600 "$HERE/compose.organisation.example.yml" "$ETC/compose.organisation.example.yml"
ok "Configuration written to $ETC (root-only)"
checkpoint "config-written"

# ── 7. 14-day period and installation ID ─────────────────────────────────────
step "Recording the installation"
TRIAL="$STATE/onprem-trial"; mkdir -p "$TRIAL"; chown root:root "$TRIAL"; chmod 755 "$TRIAL"
[[ -f $TRIAL/installed-at ]] || { printf '%s\n' "$(( $(date +%s) * 1000 ))" >"$TRIAL/installed-at"; chmod 644 "$TRIAL/installed-at"; }
[[ -f $TRIAL/installation-id ]] || { python3 -c 'import uuid;print(uuid.uuid4())' >"$TRIAL/installation-id"; chmod 644 "$TRIAL/installation-id"; }
INSTALLATION_ID=$(cat "$TRIAL/installation-id")
ok "Installation ID $INSTALLATION_ID · 14 days of use start $(date -d "@$(( $(cat "$TRIAL/installed-at") / 1000 ))" +%F)"

# ── 8. Load the signed container images ──────────────────────────────────────
step "Loading QS-VC services (this takes a few minutes)"
if [[ $SELINUX == Enforcing ]]; then
  chcon -R -t container_file_t "$PREFIX" "$ETC" "$STATE" >>"$LOG" 2>&1 || warn "could not label files for SELinux"
fi
DOCKER=docker; [[ $RUNTIME == podman ]] && DOCKER=podman
run_logged 900 "Loading signed container images ($DOCKER load)" -- "$DOCKER" load -i "$REL/qsvc-intranet-images.tar" || fail "could not load the container images (check disk space and runtime storage)"
ok "Images loaded"

compose() {
  local files=(-f "$PREFIX/current/docker-compose.prod.yml" -f "$PREFIX/current/compose.offline.yml" -f "$ETC/compose.site.yml")
  if [[ -f $ETC/compose.organisation.yml ]]; then files+=(-f "$ETC/compose.organisation.yml"); fi
  /usr/local/libexec/qsvc-compose -p "$PROJECT" --project-directory "$PREFIX/current" --env-file "$ENV" "${files[@]}" "$@"
}
run_logged 60 "Validating compose service configuration" -- compose config --quiet || fail "service configuration is invalid (see log)"
check_site_config() {
  compose config --format json | qsvc_check_origins "$SITE_ORIGIN" "$QSVC_EXPOSURE"
}
run_logged 60 "Checking merged workspace addresses" -- check_site_config || fail "workspace address conflict. Check $ETC/compose.organisation.yml and $LOG"
checkpoint "images-loaded"

# ── 9. Database ──────────────────────────────────────────────────────────────
step "Preparing the database"
set_operation "Starting PostgreSQL container"
run_logged 180 "Starting PostgreSQL container" -- compose up -d --no-build --pull never postgres || fail "the database did not start"
postgres() {
  compose exec -T postgres "$@" -U "$POSTGRES_USER" -d "$POSTGRES_DB"
}
# The image's temporary first-start server listens on Unix sockets only.
set_operation "Waiting for PostgreSQL readiness"
pg_wait_start=$(date +%s)
pg_next_tick=10
for _ in $(seq 1 120); do
  if with_timeout 10s compose exec -T postgres pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -q 2>/dev/null; then
    break
  fi
  pg_elapsed=$(( $(date +%s) - pg_wait_start ))
  if (( pg_elapsed >= pg_next_tick )); then
    printf '   … waiting for PostgreSQL (%ds)\n' "$pg_elapsed"
    log "PROGRESS (${pg_elapsed}s): waiting for PostgreSQL"
    pg_next_tick=$((pg_next_tick + 15))
  fi
  sleep 2
done
with_timeout 10s compose exec -T postgres pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -q || fail "database did not become ready"
existing_schema=$(with_timeout 20s compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT to_regclass('public.users') IS NOT NULL") || fail "could not inspect database"
if [[ $existing_schema == t ]]; then
  backup_dir="$STATE/pre-upgrade"
  install -d -m 0700 "$backup_dir"
  backup=$(mktemp "$backup_dir/qsvc.XXXXXX")
  set_operation "Backing up existing database"
  if ! with_timeout 180s compose exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom >"$backup" 2>>"$LOG" ||
     ! with_timeout 60s compose exec -T postgres pg_restore --list <"$backup" >>"$LOG" 2>&1; then
    rm -f -- "$backup"
    fail "could not create a readable database backup"
  fi
  ok "Database backup saved to $backup"
fi
migrate_db() {
  MIGRATION_DATABASE_URL="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@postgres:5432/$POSTGRES_DB" POSTGRES_SSL=disable \
    compose run -T --rm --no-deps --pull never -e MIGRATION_DATABASE_URL -e POSTGRES_SSL \
      -e NODE_PATH=/app/node_modules -v "$REL/db:/db:ro" auth node /db/migrate.js
}
run_logged 300 "Applying database schema migrations" -- migrate_db || fail "database migrations failed; review the log before retrying"
# Create or update the restricted service accounts after the schema and roles exist.
apply_db_roles() {
  {
    echo '\set ON_ERROR_STOP on'
    for pair in "qs_auth_app:qsvc_auth_service:$AUTH_DB_PASSWORD" "qs_meeting_app:qsvc_meeting_service:$MEETING_DB_PASSWORD"; do
      IFS=: read -r role group pass <<<"$pair"
      cat <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$role') THEN
    CREATE ROLE $role LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT 20 PASSWORD '$pass';
  ELSE
    ALTER ROLE $role LOGIN PASSWORD '$pass';
  END IF;
END \$\$;
GRANT $group TO $role;
SQL
    done
  } | compose exec -T postgres psql -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"
}
run_logged 60 "Configuring restricted database accounts" -- apply_db_roles || fail "could not create the database service accounts"
ok "Database ready with restricted service accounts"
checkpoint "database-ready"

# ── 10. Start services ───────────────────────────────────────────────────────
step "Starting QS-VC services"
SERVICES=(redis coturn trial-gateway sfu signaling auth meeting recording web caddy)
run_logged 300 "Starting QS-VC containers" -- compose up -d --no-build --pull never --no-deps "${SERVICES[@]}" || fail "services did not start (see log)"
container_status() { $DOCKER inspect -f '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$1" 2>/dev/null || echo "missing|"; }
healthy() {
  local raw state health
  raw=$(container_status "$1")
  IFS='|' read -r state health <<<"$raw"
  if [[ -n $health ]]; then [[ $health == healthy ]]
  else [[ $state == running ]]
  fi
}
wait_service_healthy() {
  local svc=$1 start_ts=$(date +%s) next_tick=15 raw state health elapsed
  set_operation "Waiting for $svc health"
  for _ in $(seq 1 90); do
    raw=$(container_status "$svc")
    IFS='|' read -r state health <<<"$raw"
    if [[ -n $health && $health == healthy ]] || [[ -z $health && $state == running ]]; then
      ok "$svc"
      return 0
    fi
    if [[ $state == exited || $state == dead ]]; then
      with_timeout 15s compose logs --tail 30 "${svc#qsvc-}" >>"$LOG" 2>&1 || true
      fail "$svc exited during startup (check: qsvc logs ${svc#qsvc-})"
    fi
    elapsed=$(( $(date +%s) - start_ts ))
    if [[ $health == unhealthy ]] && (( elapsed >= 20 )); then
      with_timeout 15s compose logs --tail 30 "${svc#qsvc-}" >>"$LOG" 2>&1 || true
      fail "$svc reported unhealthy (check: qsvc logs ${svc#qsvc-})"
    fi
    if (( elapsed >= next_tick )); then
      printf '   … waiting for %s (%s, %ds)\n' "$svc" "${health:-$state}" "$elapsed"
      next_tick=$((next_tick + 15))
    fi
    sleep 2
  done
  with_timeout 15s compose logs --tail 30 "${svc#qsvc-}" >>"$LOG" 2>&1 || true
  fail "$svc did not become healthy within 180s (run: qsvc logs ${svc#qsvc-})"
}
for svc in qsvc-redis qsvc-sfu qsvc-signaling qsvc-auth qsvc-meeting qsvc-recording; do
  wait_service_healthy "$svc"
done
# First administrator (password passed through the environment only, never on a command line).
create_first_admin() {
  QSVC_ADMIN_PASSWORD="$ADMIN_PASSWORD" QSVC_ADMIN_EMAIL="$QSVC_ADMIN_EMAIL" QSVC_DB_URL="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@postgres:5432/$POSTGRES_DB" \
    compose exec -T -e QSVC_ADMIN_PASSWORD -e QSVC_ADMIN_EMAIL -e QSVC_DB_URL auth node - <"$HERE/create-admin.cjs"
}
run_logged 60 "Creating first administrator account" -- create_first_admin || fail "could not create the administrator account"
unset ADMIN_PASSWORD
ok "Administrator $QSVC_ADMIN_EMAIL created"
checkpoint "services-healthy"

# ── 11. Network access, start on boot, management tool ───────────────────────
step "Opening network ports and enabling start on boot"
PORTS_UDP="3478 40000-40100 49152-49200"
if [[ $QSVC_OPEN_FIREWALL == no ]]; then
  warn "host firewall unchanged; use the organisation-approved HTTPS and media rules"
elif systemctl is-active --quiet firewalld 2>/dev/null; then
  for p in $PORTS_TCP; do firewall-cmd -q --permanent --add-port="$p/tcp"; done
  for p in $PORTS_UDP; do firewall-cmd -q --permanent --add-port="$p/udp"; done
  firewall-cmd -q --reload; ok "firewalld: opened TCP $PORTS_TCP and UDP $PORTS_UDP"
elif command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q 'Status: active'; then
  for p in $PORTS_TCP; do ufw allow "$p/tcp" >/dev/null; done
  for p in $PORTS_UDP; do ufw allow "${p/-/:}/udp" >/dev/null; done
  ok "ufw: opened TCP $PORTS_TCP and UDP $PORTS_UDP"
else
  warn "No active host firewall found; make sure your network firewall allows TCP $PORTS_TCP and UDP $PORTS_UDP from branch subnets"
fi
install -d -m 0700 "$ETC/release-keys"
install -m 0600 "$HERE/keys/Ed25519.pub" "$HERE/keys/ML-DSA-65.pub" "$ETC/release-keys/"
install -m 0755 "$HERE/bin/openssl" /usr/local/libexec/qsvc-release-openssl
install -m 0755 "$HERE/verify-update.sh" /usr/local/libexec/qsvc-verify-update
install -m 0644 "$HERE/activate.py" /usr/local/libexec/qsvc-activate.py
install -m 0755 "$HERE/qsvc" /usr/local/sbin/qsvc
install -m 0644 "$HERE/site-address.sh" /usr/local/libexec/qsvc-site-address
cat >/etc/systemd/system/qsvc.service <<EOF
[Unit]
Description=QS-VC video conferencing server
After=network-online.target $( [[ $RUNTIME == podman ]] && echo podman.socket || echo docker.service )
Wants=network-online.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/qsvc start
ExecStop=/usr/local/sbin/qsvc stop
TimeoutStartSec=600
[Install]
WantedBy=multi-user.target
EOF
printf 'RUNTIME=%s\nVERSION=%s\n' "$RUNTIME" "$VERSION" >"$ETC/runtime"
printf '%s\n' "$QSVC_EXPOSURE" >"$ETC/exposure"
printf '%s\n' "$QSVC_ADMIN_NETWORKS" >"$ETC/admin-networks"
register_boot_service() {
  systemctl daemon-reload && systemctl enable qsvc.service
}
run_logged 60 "Registering qsvc.service with systemd" -- register_boot_service \
  || fail "Could not enable automatic startup. Inspect $LOG and systemctl status qsvc.service before retrying."
systemctl is-enabled --quiet qsvc.service || fail "Automatic startup is disabled. Check qsvc.service."
checkpoint "boot-enabled"

# ── 12. Finish ───────────────────────────────────────────────────────────────
step "Final checks"
CA_NOTE=
CA_ARGS=()
if [[ $QSVC_TLS_MODE == internal ]]; then
  set_operation "Waiting for internal CA certificate"
  for _ in $(seq 1 30); do
    with_timeout 10s compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt >"$PREFIX/downloads/QS-VC-Root-CA.crt" 2>/dev/null && [[ -s $PREFIX/downloads/QS-VC-Root-CA.crt ]] && break
    sleep 2
  done
  if [[ -s $PREFIX/downloads/QS-VC-Root-CA.crt ]]; then
    chmod 644 "$PREFIX/downloads/QS-VC-Root-CA.crt"
    CA_ARGS=(--cacert "$PREFIX/downloads/QS-VC-Root-CA.crt")
    CA_NOTE="Internal CA file:    $PREFIX/downloads/QS-VC-Root-CA.crt
  Windows trust cmd: certutil -addstore -f \"Root\" QS-VC-Root-CA.crt"
  else fail "internal CA certificate unavailable; check Caddy and retry setup"; fi
elif [[ -n ${QSVC_TLS_CA:-} ]]; then
  CA_ARGS=(--cacert "$ETC/tls/health-ca.pem")
fi
set_operation "Running gateway HTTPS and qsvc doctor checks"
code=$(curl -sS --max-time 10 --retry 5 --retry-connrefused --noproxy '*' "${CA_ARGS[@]}" \
  -o /dev/null -w '%{http_code}' --connect-to "$QSVC_DOMAIN:$QSVC_HTTPS_PORT:127.0.0.1:$QSVC_HTTPS_PORT" \
  "$SITE_ORIGIN/health" 2>>"$LOG") || fail "HTTPS certificate or gateway check failed; check $LOG"
[[ $code == 200 ]] || fail "HTTPS gateway health check returned $code; check $LOG"
ok "[PASS] Local gateway HTTPS verified at $SITE_ORIGIN"
if run_logged 60 "Running qsvc doctor health checks" -- /usr/local/sbin/qsvc doctor; then
  ok "[PASS] qsvc doctor verified gateway, auth, meeting, signaling, SFU, and recording"
else
  fail "qsvc doctor reported a service failure; inspect $LOG or run 'sudo qsvc doctor'"
fi
rm -rf "$WORK"
checkpoint "complete"
ROUTE_NOTE="Make sure branch DNS resolves $QSVC_DOMAIN to the approved internal route."
[[ $SITE_IS_IP != true ]] || ROUTE_NOTE="Make sure branch devices can route to $QSVC_SERVER_IP."
SUMMARY="QS-VC is installed and running.

  Workspace URL:     $SITE_ORIGIN
  Administrator:     $QSVC_ADMIN_EMAIL
  Branch app setup:  $SITE_ORIGIN/downloads/
  Installation ID:   $INSTALLATION_ID
  14 days of use end on $(date -d "@$(( $(cat "$TRIAL/installed-at") / 1000 + 14 * 86400 ))" +%F).

Verification stages:
  [PASS] Signed package & services health (qsvc doctor)
  [PASS] Server HTTPS verified on $SITE_ORIGIN
  [NEXT] Branch PCs: trust TLS certificate if needed, open $SITE_ORIGIN, sign in via desktop ZIP
  [NEXT] Room devices: test Polycom SIP / H.323 route & media flow in Conference Control

$CA_NOTE
Access profile: $QSVC_EXPOSURE
$ROUTE_NOTE
Manage & inspect: sudo qsvc doctor | status | ping-router | logs | support-bundle
Setup checkpoint: $STATE_FILE · Log: $LOG"
log "INSTALL COMPLETE $VERSION $INSTALLATION_ID"
trap - ERR
if [[ $UI == whiptail ]]; then whiptail --title "Congratulations! Setup is complete" --msgbox "$SUMMARY" 24 78; fi
printf '\n\033[1;32mCongratulations! QS-VC Server setup is complete.\033[0m\n\n%s\n' "$SUMMARY"
