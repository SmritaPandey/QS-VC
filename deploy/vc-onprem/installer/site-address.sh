#!/usr/bin/env bash
# Call with a deployment host and port. Writes QSVC_SITE_* for setup and health probes.
qsvc_site_address() {
  local host=$1 port=$2 part
  [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || return 1
  QSVC_SITE_IP=false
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
