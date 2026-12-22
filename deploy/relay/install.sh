#!/usr/bin/env bash
# dsh-pocket 自建服务器访问的可移植安装脚本（Ubuntu/Debian，root 执行）。
# 支持从本目录安装，也支持从 GitHub 的指定提交下载整套安装文件。
# 首次申请证书前，请先在云安全组和本机防火墙放行 TCP 80 与所选端口（默认 18444）。
set -euo pipefail

usage() {
  cat <<'USAGE'
用法：curl -fsSL GitHub-Raw单文件安装包链接 | sudo bash
      sudo bash install.sh --ip 新服务器公网IP [--port 18444] [--email 你的邮箱]
      bash install.sh --from-github 固定提交的GitHub-Raw链接 [--ip 公网IPv4]
      sudo /opt/dsh-pocket-relay/install.sh --pairing
  --ip    公网 IPv4（更新时沿用，首次安装时可自动检测）
  --port  手机访问和电脑 WSS 端口（更新时沿用，首次安装默认 18444）
  --email 可选：Let's Encrypt 通知邮箱；不填则无邮箱注册
USAGE
}

# 在当前权限下取齐安装文件，再交给原有安装流程。
install_from_github() (
  local url="${1:-}" download_dir source file
  local files=(install.sh dsh_pocket_relay.py)
  if ! [[ "$url" =~ ^https://raw\.githubusercontent\.com/[a-zA-Z0-9][a-zA-Z0-9-]*/[a-zA-Z0-9_][a-zA-Z0-9_.-]*/[0-9a-fA-F]{40}/deploy/relay/install\.sh$ ]]; then
    echo "请提供含 40 位提交 SHA 的 GitHub Raw 安装脚本链接。" >&2
    exit 2
  fi
  shift
  source="${url%/install.sh}"
  download_dir="$(mktemp -d)"
  cleanup_download() {
    for file in "${files[@]}"; do
      rm -f -- "$download_dir/$file"
    done
    rmdir -- "$download_dir"
  }
  trap cleanup_download EXIT

  for file in "${files[@]}"; do
    curl -q --proto '=https' --proto-redir '=https' -fsSL --retry 2 --connect-timeout 10 --max-time 45 \
      "$source/$file" -o "$download_dir/$file"
    if [ ! -s "$download_dir/$file" ]; then
      echo "安装文件下载后为空：$file" >&2
      exit 1
    fi
  done

  if [ "$(id -u)" -eq 0 ]; then
    bash "$download_dir/install.sh" "$@"
  else
    sudo bash "$download_dir/install.sh" "$@"
  fi
)

if [ "${1:-}" = "--from-github" ]; then
  shift
  install_from_github "$@"
  exit
fi

APP_DIR=/opt/dsh-pocket-relay
VENV="$APP_DIR/venv"
CFG=/etc/dsh-pocket-relay
CERTBOT_DIR="$CFG/certbot"
ACME_ROOT=/var/www/dsh-pocket-acme
UNIT_DIR=/etc/systemd/system
RELAY_SERVICE=dsh-pocket-relay.service
RENEW_SERVICE=dsh-pocket-certbot.service
RENEW_TIMER=dsh-pocket-certbot.timer
SERVICE_USER=dsh-pocket-relay
PUBLIC_CONFIG="$CFG/public-url"
TOKEN_FILE="$CFG/token"
CERT_FILE="$CFG/tls/fullchain.pem"
KEY_FILE="$CFG/tls/privkey.pem"

fail() {
  echo "$*" >&2
  exit 1
}

# 检查四段十进制数字及每段的取值范围。
valid_ipv4() {
  local address="$1" octet
  local -a octets
  [[ "$address" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
  IFS=. read -r -a octets <<< "$address"
  for octet in "${octets[@]}"; do
    (( 10#$octet <= 255 )) || return 1
  done
}

# 按顺序查询，首次拿到有效地址就结束。
detect_public_ipv4() {
  local endpoint address
  command -v curl >/dev/null || return 1
  for endpoint in \
    'https://api.ipify.org' \
    'https://ifconfig.me/ip' \
    'https://checkip.amazonaws.com'
  do
    if address="$(curl -q -4 -fsS --max-time 8 "$endpoint" 2>/dev/null)"; then
      address="${address%$'\r'}"
      if valid_ipv4 "$address"; then
        printf '%s\n' "$address"
        return 0
      fi
    fi
  done
  return 1
}

valid_relay_token() {
  local token="$1"
  [[ ${#token} -ge 32 && ${#token} -le 256 && "$token" =~ ^[A-Za-z0-9_-]+$ ]]
}

show_pairing() {
  local public_url token
  [ -s "$PUBLIC_CONFIG" ] && [ -s "$TOKEN_FILE" ] || fail "中继尚未部署。"
  public_url=$(<"$PUBLIC_CONFIG")
  token=$(<"$TOKEN_FILE")
  [[ "$public_url" =~ ^https://[0-9.]+:[0-9]+$ ]] && valid_relay_token "$token" || fail "中继地址或接入密钥无效。"
  printf '电脑在「手机访问 → 自建服务器访问」粘贴以下配对链接：\n%s/#key=%s\n手机公网地址：%s/\n' "$public_url" "$token" "$public_url"
}

port_listening() {
  ss -H -lnt "sport = :$1" | awk 'END { exit !NR }'
}

port_owned_by() {
  local port="$1" pid="$2"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  ss -H -lntp "sport = :$port" | grep -F "pid=$pid," >/dev/null
}

wait_for_port() {
  local port="$1" pid="$2"
  for _ in $(seq 1 30); do
    if port_owned_by "$port" "$pid"; then return 0; fi
    if ! kill -0 "$pid" 2>/dev/null; then return 1; fi
    sleep 0.2
  done
  return 1
}

restart_relay() {
  local port="$1" pid attempt
  systemctl restart "$RELAY_SERVICE" || return 1
  for attempt in $(seq 1 30); do
    pid=$(systemctl show -p MainPID --value "$RELAY_SERVICE")
    if systemctl is-active --quiet "$RELAY_SERVICE" && port_owned_by "$port" "$pid" && port_owned_by 80 "$pid"; then
      return 0
    fi
    sleep 0.2
  done
  journalctl -u "$RELAY_SERVICE" -n 20 --no-pager >&2 || true
  return 1
}

# 准备并校验完整证书对，再更新中继实际读取的文件。
stage_certificate() {
  local lineage="$1" ip="$2"
  install -m 0644 "$lineage/fullchain.pem" "$WORK_DIR/staged-fullchain.pem"
  install -m 0600 "$lineage/privkey.pem" "$WORK_DIR/staged-privkey.pem"
  openssl verify -verify_ip "$ip" -CAfile /etc/ssl/certs/ca-certificates.crt \
    -untrusted "$WORK_DIR/staged-fullchain.pem" "$WORK_DIR/staged-fullchain.pem" >/dev/null
  "$VENV/bin/python" -I -c 'import ssl,sys; ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(*sys.argv[1:])' \
    "$WORK_DIR/staged-fullchain.pem" "$WORK_DIR/staged-privkey.pem"
}

publish_certificate() {
  install -m 0644 "$WORK_DIR/staged-fullchain.pem" "$CERT_FILE"
  install -m 0640 -g "$SERVICE_USER" "$WORK_DIR/staged-privkey.pem" "$KEY_FILE"
}

backup_files() {
  local target
  for target in "$@"; do
    if [ -f "$target" ]; then cp -p -- "$target" "$WORK_DIR/old-${target##*/}"; fi
    backed_up+=("$target")
  done
}

restore_files() {
  local target old
  for target in "${backed_up[@]}"; do
    old="$WORK_DIR/old-${target##*/}"
    if [ -f "$old" ]; then
      cp -p -- "$old" "$target" || echo "恢复失败：$target" >&2
    else
      rm -f -- "$target" || echo "清理失败：$target" >&2
    fi
  done
}

begin_work() {
  command -v flock >/dev/null || fail "系统缺少 flock，请安装 util-linux。"
  install -d -m 0755 "$CFG"
  exec 9>"$CFG/install.lock"
  flock -w 30 9 || fail "已有安装或证书更新正在运行，请稍后重试。"
  WORK_DIR="$(mktemp -d)"
  ACME_PID=''
  rollback=0
  update_units=0
  old_relay_active=0
  old_relay_enabled=0
  old_timer_active=0
  old_timer_enabled=0
  backed_up=()
  trap finish_work EXIT
}

stop_bootstrap_acme() {
  if [ -n "$ACME_PID" ]; then
    kill "$ACME_PID" 2>/dev/null || true
    wait "$ACME_PID" 2>/dev/null || true
    ACME_PID=''
  fi
}

finish_work() {
  local result=$? file
  stop_bootstrap_acme
  if [ "$rollback" -eq 1 ]; then
    echo "部署失败，正在恢复上一次中继配置。" >&2
    if [ "$update_units" -eq 1 ]; then
      if [ "$old_timer_enabled" -eq 0 ]; then systemctl disable "$RENEW_TIMER" >/dev/null 2>&1 || true; fi
      if [ "$old_relay_enabled" -eq 0 ]; then systemctl disable "$RELAY_SERVICE" >/dev/null 2>&1 || true; fi
      if [ "$old_timer_active" -eq 0 ]; then systemctl stop "$RENEW_TIMER" >/dev/null 2>&1 || true; fi
      if [ "$old_relay_active" -eq 0 ]; then systemctl stop "$RELAY_SERVICE" >/dev/null 2>&1 || true; fi
    fi
    restore_files
    if [ "$update_units" -eq 1 ]; then systemctl daemon-reload || true; fi
    if [ "$old_relay_active" -eq 1 ]; then
      systemctl restart "$RELAY_SERVICE" || echo "旧服务重启失败，请查看 systemd 日志。" >&2
    fi
    if [ "$update_units" -eq 1 ] && [ "$old_timer_active" -eq 1 ]; then
      systemctl restart "$RENEW_TIMER" || echo "旧续期定时器恢复失败，请查看 systemd 日志。" >&2
    fi
  fi
  for file in "$WORK_DIR"/*; do
    if [ -f "$file" ]; then rm -f -- "$file" || true; fi
  done
  rmdir -- "$WORK_DIR" || true
  return "$result"
}

# 每次续期检查成功后同步当前中继的证书，也能重试上次未完成的部署。
deploy_renewed_certificate() {
  local current host port lineage
  begin_work
  current=$(<"$PUBLIC_CONFIG")
  [[ "$current" =~ ^https://([0-9.]+):([0-9]+)$ ]] || fail "已部署的公网地址无效。"
  host="${BASH_REMATCH[1]}"
  port="${BASH_REMATCH[2]}"
  lineage="$CERTBOT_DIR/live/$host"
  [[ "${RENEWED_LINEAGE:-$lineage}" == "$lineage" ]] || fail "续期证书与当前中继配置不匹配。"
  if cmp -s "$lineage/fullchain.pem" "$CERT_FILE" && cmp -s "$lineage/privkey.pem" "$KEY_FILE"; then return; fi
  stage_certificate "$lineage" "$host"
  backup_files "$CERT_FILE" "$KEY_FILE"
  if systemctl is-active --quiet "$RELAY_SERVICE"; then old_relay_active=1; fi
  rollback=1
  publish_certificate
  if [ "$old_relay_active" -eq 1 ]; then restart_relay "$port"; fi
  rollback=0
}

IP=""
PORT=""
EMAIL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ip) IP="${2:?--ip 需要一个参数}"; shift 2;;
    --ip=*) IP="${1#*=}"; shift;;
    --port) PORT="${2:?--port 需要一个参数}"; shift 2;;
    --port=*) PORT="${1#*=}"; shift;;
    --email) EMAIL="${2:?--email 需要一个参数}"; shift 2;;
    --email=*) EMAIL="${1#*=}"; shift;;
    --pairing|--deploy-cert)
      [ "$#" -eq 1 ] || fail "此模式不接受其他参数。"
      [ "$(id -u)" -eq 0 ] || fail "此操作需要 root 权限。"
      if [ "$1" = "--pairing" ]; then show_pairing; else deploy_renewed_certificate; fi
      exit;;
    -h|--help) usage; exit 0;;
    *) echo "未知参数：$1" >&2; usage >&2; exit 2;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "请用 root 权限运行：sudo bash install.sh --ip 新公网IP" >&2
  exit 1
fi

if [ -z "${BASH_SOURCE[0]:-}" ]; then
  echo "通过标准输入安装时请使用 --from-github 固定提交的 GitHub Raw 链接。" >&2
  exit 2
fi
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
[ -f "$SCRIPT_DIR/dsh_pocket_relay.py" ] || fail "缺少同目录的 dsh_pocket_relay.py。"
begin_work

if [ -s "$PUBLIC_CONFIG" ]; then
  previous_url=$(<"$PUBLIC_CONFIG")
  [[ "$previous_url" =~ ^https://([0-9.]+):([0-9]+)$ ]] || fail "现有公网地址配置无效。"
  IP="${IP:-${BASH_REMATCH[1]}}"
  PORT="${PORT:-${BASH_REMATCH[2]}}"
fi
PORT="${PORT:-18444}"

if [ -z "$IP" ]; then
  IP="$(detect_public_ipv4)" || fail '无法自动获取有效的公网 IPv4，请重新运行安装命令并传入 --ip 你的公网IPv4。'
fi
valid_ipv4 "$IP" || fail "公网 IP 格式不对：$IP"
if ! [[ "$PORT" =~ ^[0-9]{1,5}$ ]]; then echo "端口必须是数字：$PORT" >&2; exit 1; fi
PORT=$((10#$PORT))
if [ "$PORT" -lt 1024 ] || [ "$PORT" -gt 65535 ] || [ "$PORT" -eq 80 ]; then
  echo "端口请选 1024-65535 且不能是 80：$PORT" >&2
  exit 1
fi

PUBLIC_URL="https://${IP}:${PORT}"

# 安装最小系统依赖；Python 虚拟环境里装 aiohttp 和 Certbot。
export DEBIAN_FRONTEND=noninteractive
echo "[1/6] 安装系统依赖（只包含本中继必要组件）..."
apt-get update -qq
apt-get install -y --no-install-recommends python3 python3-venv ca-certificates curl openssl iproute2 >"$WORK_DIR/apt.log" 2>&1 || { tail -n 30 "$WORK_DIR/apt.log" >&2; exit 1; }
if ! "$VENV/bin/python" -c 'import aiohttp' >/dev/null 2>&1 || [ ! -x "$VENV/bin/certbot" ]; then
  echo "[2/6] 创建隔离 Python 环境并安装 aiohttp + Certbot..."
  install -d -m 0755 "$APP_DIR"
  if [ ! -x "$VENV/bin/python" ]; then python3 -m venv "$VENV"; fi
  echo "正在从 PyPI 下载并安装 Python 依赖..."
  PIP_CONFIG_FILE=/dev/null "$VENV/bin/pip" --isolated install --disable-pip-version-check \
    --progress-bar on --index-url https://pypi.org/simple 'aiohttp>=3.9,<4' 'certbot>=5.4,<6'
else
  echo "[2/6] 复用已有 Python 环境（aiohttp + Certbot）"
fi
if ! "$VENV/bin/python" -c 'import ipaddress,sys; ip=ipaddress.IPv4Address(sys.argv[1]); assert ip.is_global and not ip.is_multicast and not ip.is_reserved and not ip.is_loopback' "$IP" >/dev/null 2>&1; then
  echo "IP 不是可公网路由的 IPv4：$IP" >&2; exit 1
fi

echo "[3/6] 创建专用服务账户、目录和接入密钥..."
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/dsh-pocket-relay --shell /usr/sbin/nologin --user-group "$SERVICE_USER"
fi
install -d -m 0755 "$APP_DIR" "$CFG" "$CFG/tls" "$ACME_ROOT/.well-known/acme-challenge"
install -d -m 0700 "$CERTBOT_DIR"
install -d -m 0750 -o "$SERVICE_USER" -g "$SERVICE_USER" /var/lib/dsh-pocket-relay
if [ ! -s "$TOKEN_FILE" ]; then
  (umask 077; "$VENV/bin/python" -c 'import secrets; print(secrets.token_urlsafe(32))' > "$TOKEN_FILE")
fi
valid_relay_token "$(<"$TOKEN_FILE")" || fail "已有中继接入密钥格式无效，请检查 $TOKEN_FILE。"
chown root:"$SERVICE_USER" "$TOKEN_FILE"
chmod 0640 "$TOKEN_FILE"

# 已运行的中继继续处理请求和 HTTP-01，等新配置就绪后再重启。
previous_pid=''
if systemctl is-active --quiet "$RELAY_SERVICE"; then
  previous_pid=$(systemctl show -p MainPID --value "$RELAY_SERVICE")
  old_relay_active=1
fi
if systemctl is-enabled --quiet "$RELAY_SERVICE"; then old_relay_enabled=1; fi
if systemctl is-active --quiet "$RENEW_TIMER"; then old_timer_active=1; fi
if systemctl is-enabled --quiet "$RENEW_TIMER"; then old_timer_enabled=1; fi
if systemctl is-active --quiet "$RENEW_SERVICE"; then fail "证书正在续期，请稍后再更新。"; fi
for listen_port in 80 "$PORT"; do
  if port_listening "$listen_port" && ! port_owned_by "$listen_port" "$previous_pid"; then
    fail "TCP $listen_port 已由其他程序占用，请释放该端口后重试。"
  fi
done

CERT_LIVE="$CERTBOT_DIR/live/$IP"
if [ ! -s "$CERT_LIVE/fullchain.pem" ] || [ ! -s "$CERT_LIVE/privkey.pem" ] || ! openssl x509 -in "$CERT_LIVE/fullchain.pem" -checkend 0 -noout >/dev/null; then
  echo "[4/6] 申请 Let's Encrypt IP 地址证书（需公网能访问此服务器的 TCP 80）..."
  if ! port_owned_by 80 "$previous_pid"; then
    "$VENV/bin/python" "$SCRIPT_DIR/dsh_pocket_relay.py" --acme-only --http-listen 0.0.0.0:80 --acme-root "$ACME_ROOT" \
      9>&- >"$WORK_DIR/acme.log" 2>&1 &
    ACME_PID=$!
    if ! wait_for_port 80 "$ACME_PID"; then
      cat "$WORK_DIR/acme.log" >&2
      fail "临时证书校验服务启动失败。"
    fi
  fi
  ACCOUNT_ARGS=(--register-unsafely-without-email)
  if [ -n "$EMAIL" ]; then ACCOUNT_ARGS=(--email "$EMAIL"); fi
  if ! "$VENV/bin/certbot" certonly --non-interactive --agree-tos "${ACCOUNT_ARGS[@]}" --webroot --webroot-path "$ACME_ROOT" --cert-name "$IP" --ip-address "$IP" --preferred-profile shortlived --config-dir "$CERTBOT_DIR" --work-dir "$APP_DIR/certbot-work" --logs-dir "$APP_DIR/certbot-logs"; then
    fail "证书申请失败。请确认 TCP 80 已放行，且 $IP 是这台服务器的公网 IP。"
  fi
  stop_bootstrap_acme
else
  echo "[4/6] 复用已有 IP 证书（$IP）"
fi
stage_certificate "$CERT_LIVE" "$IP"

echo "[5/6] 写入 systemd 服务并启动..."
backup_files "$APP_DIR/install.sh" "$APP_DIR/dsh_pocket_relay.py" "$PUBLIC_CONFIG" "$CERT_FILE" "$KEY_FILE" \
  "$UNIT_DIR/$RELAY_SERVICE" "$UNIT_DIR/$RENEW_SERVICE" "$UNIT_DIR/$RENEW_TIMER"
update_units=1
rollback=1
if [ "$old_timer_active" -eq 1 ]; then systemctl stop "$RENEW_TIMER"; fi
if systemctl is-active --quiet "$RENEW_SERVICE"; then fail "证书正在续期，请稍后再更新。"; fi
if ! [ "$SCRIPT_DIR" -ef "$APP_DIR" ]; then
  install -m 0644 "$SCRIPT_DIR/dsh_pocket_relay.py" "$APP_DIR/dsh_pocket_relay.py"
  install -m 0755 "$SCRIPT_DIR/install.sh" "$APP_DIR/install.sh"
fi
printf '%s\n' "$PUBLIC_URL" > "$PUBLIC_CONFIG"
chmod 0644 "$PUBLIC_CONFIG"
publish_certificate
cat > "$UNIT_DIR/$RELAY_SERVICE" <<EOF
[Unit]
Description=DSH Pocket self-hosted relay (HTTPS ${PORT} / ACME HTTP 80)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
ExecStart=${VENV}/bin/python ${APP_DIR}/dsh_pocket_relay.py --listen 0.0.0.0:${PORT} --http-listen 0.0.0.0:80 --public-url ${PUBLIC_URL} --cert ${CFG}/tls/fullchain.pem --key ${CFG}/tls/privkey.pem --token-file ${CFG}/token --acme-root ${ACME_ROOT} --acquire-timeout 6
Restart=on-failure
RestartSec=2
TimeoutStopSec=8
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
EOF
cat > "$UNIT_DIR/$RENEW_SERVICE" <<EOF
[Unit]
Description=Renew the IP certificate for dsh-pocket self-hosted access
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
Environment=PYTHONWARNINGS=ignore
ExecStart=${VENV}/bin/certbot renew --quiet --cert-name ${IP} --config-dir ${CERTBOT_DIR} --work-dir ${APP_DIR}/certbot-work --logs-dir ${APP_DIR}/certbot-logs
ExecStartPost=${APP_DIR}/install.sh --deploy-cert
EOF
cat > "$UNIT_DIR/$RENEW_TIMER" <<EOF
[Unit]
Description=Twice-daily renewal check for the dsh-pocket IP certificate

[Timer]
OnCalendar=*-*-* 00,12:17:00
RandomizedDelaySec=30m
Persistent=true

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
restart_relay "$PORT" || fail "中继启动失败。"
systemctl enable "$RELAY_SERVICE"
systemctl enable --now "$RENEW_TIMER"
systemctl is-active --quiet "$RENEW_TIMER" || fail "证书续期定时器没有启动。"
rollback=0

echo "[6/6] 部署完成，下面是服务器配对信息："
show_pairing
echo "请保持云安全组和防火墙放行 TCP 80（证书续期）和 TCP ${PORT}。"
