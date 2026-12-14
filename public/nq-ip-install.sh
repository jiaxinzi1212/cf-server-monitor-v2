#!/usr/bin/env bash
set -euo pipefail

export HOME="${HOME:-/root}"
RUNNER_ONLY=0
case "${1:-}" in
  --runner-only) RUNNER_ONLY=1 ;;
  "") ;;
  *) echo "[ERROR] Unsupported option: $1" >&2; exit 1 ;;
esac
RUNNER=/usr/local/bin/cfsm-nodequality
CRON_FILE=/etc/crontabs/root
LOCAL_START=/etc/local.d/cfsm-crond.start

if [ "$(id -u)" -ne 0 ]; then
  echo "[ERROR] 请使用 root 运行" >&2
  exit 1
fi

for cmd in bash curl grep sed awk date; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "[ERROR] 缺少依赖：$cmd" >&2
    exit 1
  }
done

find_probe_config() {
  for file in \
    /etc/config/cf-probe/config.conf \
    /root/.cf-probe/config.conf \
    "${HOME:-/root}/.cf-probe/config.conf"
  do
    if [ -f "$file" ]; then
      printf '%s\n' "$file"
      return 0
    fi
  done
  return 1
}

PROBE_CONFIG="$(find_probe_config || true)"
if [ -z "$PROBE_CONFIG" ]; then
  echo "[ERROR] 没找到 cf-probe 配置 config.conf" >&2
  exit 1
fi

# Only replace a compatible installed IPQuality runner during an in-place upgrade.
if [ -L "$RUNNER" ]; then
  echo "[ERROR] Refusing to replace a symbolic link" >&2
  exit 1
fi
if [ "$RUNNER_ONLY" -eq 1 ] && { [ ! -f "$RUNNER" ] || ! grep -q 'IPQuality-only test started' "$RUNNER"; }; then
  echo "[ERROR] No compatible installed IPQuality runner; use the appropriate full installer" >&2
  exit 1
fi
INSTALL_LOCK=/tmp/cfsm-nodequality.lock
if ! mkdir "$INSTALL_LOCK" 2>/dev/null; then
  echo "[ERROR] A test or installer is already running" >&2
  exit 1
fi
RUNNER_TMP=""
trap 'if [ -n "$RUNNER_TMP" ]; then rm -f "$RUNNER_TMP"; fi; rmdir "$INSTALL_LOCK" 2>/dev/null || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
RUNNER_TMP=$(mktemp "$RUNNER.new.XXXXXX")
cat > "$RUNNER_TMP" <<'RUNNER_EOF'
#!/usr/bin/env bash
set -u
umask 077
export HOME="${HOME:-/root}"

LOG_FILE=/var/log/cfsm-nodequality.log
LOCK_DIR=/tmp/cfsm-nodequality.lock
STATE_DIR=/var/lib/cfsm-nodequality
LAST_RUN_FILE="$STATE_DIR/last-scheduled-success"
SCHEDULED=0
[ "${1:-}" = "--scheduled" ] && SCHEDULED=1

find_probe_config() {
  for file in \
    /etc/config/cf-probe/config.conf \
    /root/.cf-probe/config.conf \
    "${HOME:-/root}/.cf-probe/config.conf"
  do
    if [ -f "$file" ]; then
      printf '%s\n' "$file"
      return 0
    fi
  done
  return 1
}

read_config_value() {
  key="$1"
  file="$2"
  line="$(grep -m1 "^${key}=" "$file" 2>/dev/null || true)"
  value="${line#*=}"
  value="${value#\"}"
  value="${value%\"}"
  printf '%s' "$value"
}

cleanup() {
  rm -rf "$LOCK_DIR" "$TMP_DIR" 2>/dev/null || true
}

mkdir -p "$STATE_DIR"

if [ "$SCHEDULED" -eq 1 ]; then
  BJ_DAY="$(TZ='CST-8' date '+%d')"
  BJ_HOUR="$(TZ='CST-8' date '+%H')"
  BJ_STAMP="$(TZ='CST-8' date '+%Y%m%d')"
  if { [ "$BJ_DAY" != "01" ] && [ "$BJ_DAY" != "15" ]; } || [ "$BJ_HOUR" != "03" ]; then
    exit 0
  fi
  if [ -f "$LAST_RUN_FILE" ] && [ "$(cat "$LAST_RUN_FILE" 2>/dev/null || true)" = "$BJ_STAMP" ]; then
    exit 0
  fi
fi

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  echo "[$(date '+%F %T')] IPQuality already running; skip." >> "$LOG_FILE"
  exit 0
fi

TMP_DIR="$(mktemp -d /tmp/cfsm-ipquality.XXXXXX)"
trap cleanup EXIT INT TERM

PROBE_CONFIG="$(find_probe_config || true)"
if [ -z "$PROBE_CONFIG" ]; then
  echo "[$(date '+%F %T')] ERROR: cf-probe config not found" >> "$LOG_FILE"
  exit 1
fi

SERVER_ID="$(read_config_value SERVER_ID "$PROBE_CONFIG")"
SECRET="$(read_config_value SECRET "$PROBE_CONFIG")"
WORKER_URL="$(read_config_value WORKER_URL "$PROBE_CONFIG")"

if [ -z "$SERVER_ID" ] || [ -z "$SECRET" ] || [ -z "$WORKER_URL" ]; then
  echo "[$(date '+%F %T')] ERROR: invalid cf-probe config" >> "$LOG_FILE"
  exit 1
fi

BASE_URL="${WORKER_URL%/}"
BASE_URL="${BASE_URL%/update}"
REPORT_ENDPOINT="${BASE_URL}/api/nq-report"
IP_SCRIPT="$TMP_DIR/ip.sh"
TMP_OUTPUT="$TMP_DIR/ipquality.log"
LOCAL_REPORT="$TMP_DIR/report.txt"
PAYLOAD_FILE="$TMP_DIR/payload.json"
RESPONSE_FILE="$TMP_DIR/response.json"

{
  echo
  echo "============================================================"
  echo "[$(date '+%F %T')] IPQuality-only test started"
  echo "server_id=$SERVER_ID"
} >> "$LOG_FILE"

if ! curl -fL --retry 3 --connect-timeout 15 --max-time 90 \
  https://raw.githubusercontent.com/xykt/IPQuality/main/ip.sh \
  -o "$IP_SCRIPT" >> "$LOG_FILE" 2>&1; then
  echo "[$(date '+%F %T')] ERROR: failed to download IPQuality" >> "$LOG_FILE"
  exit 1
fi

set +e
HOME=/root bash "$IP_SCRIPT" -4 -y -o "$LOCAL_REPORT" > "$TMP_OUTPUT" 2>&1
TEST_RC=$?
set -e

cat "$TMP_OUTPUT" >> "$LOG_FILE"
REPORT_URL="$(grep -Eio 'https://report\.check\.place/ip/[A-Za-z0-9_-]+\.svg' "$TMP_OUTPUT" | tail -n 1 || true)"
TESTED_AT="$(date +%s)"

if ! command -v jq >/dev/null 2>&1; then
  echo "[$(date '+%F %T')] ERROR: jq unavailable after IPQuality test" >> "$LOG_FILE"
  exit 1
fi

# CF local report always takes priority, even when SVG generation succeeds.
# Keep a valid SVG as an optional backup. Never invent missing test results.
if [ -s "$LOCAL_REPORT" ] &&
   grep -Eiq 'IP质量体检报告|IP QUALITY CHECK REPORT' "$LOCAL_REPORT" &&
   grep -Eiq '黑名单检测|BLACKLIST' "$LOCAL_REPORT" &&
   [ "$(wc -c < "$LOCAL_REPORT")" -le 32768 ]; then
  MODE=local
  echo "[$(date '+%F %T')] Local-first IPQuality report" >> "$LOG_FILE"
  jq -n --arg id "$SERVER_ID" --arg secret "$SECRET" \
    --rawfile report_text "$LOCAL_REPORT" --arg report_url "$REPORT_URL" \
    --argjson tested_at "$TESTED_AT" \
    '{id:$id,secret:$secret,report_text:$report_text,report_url:$report_url,tested_at:$tested_at}' > "$PAYLOAD_FILE"
elif [ -n "$REPORT_URL" ]; then
  MODE=external
  echo "[$(date '+%F %T')] WARN: local report incomplete; using external backup" >> "$LOG_FILE"
  jq -n --arg id "$SERVER_ID" --arg secret "$SECRET" \
    --arg report_url "$REPORT_URL" --argjson tested_at "$TESTED_AT" \
    '{id:$id,secret:$secret,report_url:$report_url,tested_at:$tested_at}' > "$PAYLOAD_FILE"
else
  echo "[$(date '+%F %T')] ERROR: neither a report URL nor a complete local IPQuality report (exit=$TEST_RC)" >> "$LOG_FILE"
  exit 1
fi

if curl -fsS --connect-timeout 15 --max-time 60 \
  -X POST "$REPORT_ENDPOINT" \
  -H 'Content-Type: application/json' \
  --data-binary "@$PAYLOAD_FILE" -o "$RESPONSE_FILE" 2>> "$LOG_FILE" &&
  jq -e '.success == true and (.report_url | type == "string" and length > 0)' "$RESPONSE_FILE" >/dev/null 2>&1; then
  cat "$RESPONSE_FILE" >> "$LOG_FILE"
  echo >> "$LOG_FILE"
  REPORT_URL="$(jq -r '.report_url' "$RESPONSE_FILE")"
  MODE="$(jq -r '.report_mode // "external"' "$RESPONSE_FILE")"
  echo "[$(date '+%F %T')] uploaded: $REPORT_URL ($MODE)" >> "$LOG_FILE"
  if [ "$SCHEDULED" -eq 1 ]; then
    printf '%s\n' "$BJ_STAMP" > "$LAST_RUN_FILE"
  fi
  printf '%s\n' "$REPORT_URL"
else
  echo "[$(date '+%F %T')] ERROR: failed to upload $MODE report to $REPORT_ENDPOINT" >> "$LOG_FILE"
  exit 1
fi
RUNNER_EOF

bash -n "$RUNNER_TMP"
chmod 700 "$RUNNER_TMP"
if [ -f "$RUNNER" ]; then
  mkdir -p -m 700 /root/cfsm-nodequality-backups
  BACKUP=$(mktemp -d /root/cfsm-nodequality-backups/local-report.XXXXXX)
  cp -p "$RUNNER" "$BACKUP/cfsm-nodequality"
  echo "[INFO] Backup: $BACKUP/cfsm-nodequality"
fi
mv -f "$RUNNER_TMP" "$RUNNER"
RUNNER_TMP=""
if [ "$RUNNER_ONLY" -eq 1 ]; then
  echo "[OK] Existing IPQuality runner updated; schedule and CF agent unchanged."
  exit 0
fi

mkdir -p /etc/crontabs
[ -f "$CRON_FILE" ] || touch "$CRON_FILE"
sed -i '/# CFSM_NODEQUALITY$/d;/cfsm-nodequality --scheduled/d' "$CRON_FILE" 2>/dev/null || true
printf '%s\n' "*/5 * * * * $RUNNER --scheduled # CFSM_NODEQUALITY" >> "$CRON_FILE"
chmod 600 "$CRON_FILE" 2>/dev/null || true

# OpenRC owns crond where available; do not start a duplicate daemon.
if command -v rc-update >/dev/null 2>&1; then
  rc-update add crond default >/dev/null 2>&1 || true
fi
if command -v rc-service >/dev/null 2>&1; then
  if ! pidof crond >/dev/null 2>&1; then
    rc-service crond start || true
    sleep 2
  fi
  if ! pidof crond >/dev/null 2>&1; then
    echo "[WARN] OpenRC crond has no running process; check rc-service crond status" >&2
  fi
else
  if ! pidof crond >/dev/null 2>&1 && [ -x /usr/sbin/crond ]; then
    /usr/sbin/crond -b -l 8 -L /var/log/crond.log -c /etc/crontabs || true
  fi
fi

echo "[OK] IPQuality-only NQ 定时任务已安装（Alpine/BusyBox cron）"
echo "     时间：每月 1 日、15 日，北京时间 03 点；每 5 分钟检查一次。"
echo "[INFO] cf-probe 配置：$PROBE_CONFIG"
echo "[INFO] 执行脚本：$RUNNER"
echo "[INFO] 日志：/var/log/cfsm-nodequality.log"
echo
echo "立即测试一次："
echo "  HOME=/root $RUNNER"
echo
echo "查看日志："
echo "  tail -n 100 /var/log/cfsm-nodequality.log"
