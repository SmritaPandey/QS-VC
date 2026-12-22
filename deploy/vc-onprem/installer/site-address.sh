#!/usr/bin/env bash
# Call with a deployment host and port. Writes QSVC_SITE_* for setup and health probes.
qsvc_site_address() {
  local host=$1 port=$2 part
  [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || return 1
  QSVC_SITE_IP=false
  # A copied invitation must never resolve to the recipient's own computer.
  case "$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')" in
    localhost|*.localhost|localhost.localdomain|localhost.localdomain6|ip6-localhost|0.*|127.*) return 1 ;;
  esac
  if [[ $host =~ ^[0-9.]+$ ]]; then
    [[ $host =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
    local octets
    IFS=. read -r -a octets <<< "$host"
    for part in "${octets[@]}"; do
      [[ $part == 0 || $part != 0* ]] && (( 10#$part <= 255 )) || return 1
    done
    QSVC_SITE_IP=true
  else
    [[ $host =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$ && ${#host} -le 253 ]] || return 1
    local labels
    IFS=. read -r -a labels <<< "$host"
    for part in "${labels[@]}"; do
      (( ${#part} <= 63 )) || return 1
    done
  fi
  QSVC_SITE_ORIGIN="https://$host"
  [[ $port == 443 ]] || QSVC_SITE_ORIGIN+=":$port"
}

# Run from the local server with a root-managed configuration, never a web request.
qsvc_router_ping() {
  local file=$1 target
  if [[ ! -s $file ]]; then
    echo "Configure the site router IPv4 address in $file first." >&2
    return 2
  fi
  target=$(< "$file")
  if ! qsvc_site_address "$target" 443 || [[ $QSVC_SITE_IP != true ]]; then
    echo "Expected one literal IPv4 address in $file." >&2
    return 2
  fi
  if ! command -v ping >/dev/null; then
    echo 'The Linux ping utility is unavailable on this server.' >&2
    return 2
  fi
  if ping -n -c 1 -W 2 -w 3 "$target"; then
    echo 'PASS site router answered ICMP'
  else
    echo 'FAIL no ICMP reply from site router. Check routing and firewall policy.' >&2
    return 1
  fi
}

# Read only the merged Compose model. Never print secrets from the environment.
qsvc_check_origins() {
  python3 -c '
import json, sys
services = json.load(sys.stdin)["services"]
origin, exposure = sys.argv[1:]
required = {"auth": {"WEB_URL": origin, "QSVC_PUBLIC_URL": origin,
                     "QSVC_ONPREM_EXPOSURE": exposure,
                     "QSVC_PUBLIC_MEETING_ORIGIN": origin if exposure == "public" else ""},
            "meeting": {"WEB_URL": origin}, "signaling": {}, "recording": {}, "sfu": {}}
for name, expected in required.items():
    env = services[name]["environment"]
    if name in ("meeting", "signaling", "auth"):
        expected["QSVC_DEPLOYMENT"] = "onprem"
    for key, value in expected.items():
        if env.get(key) != value:
            sys.exit(f"Unexpected {name}.{key}. Review /etc/qsvc/compose.organisation.yml for stale site overrides.")
    if origin not in [s.strip() for s in env.get("CORS_ORIGINS", "").split(",")]:
        sys.exit(f"{name}.CORS_ORIGINS excludes the workspace. Review /etc/qsvc/compose.organisation.yml.")
' "$1" "$2"
}
