#!/usr/bin/env bash
set -euo pipefail
umask 077
export HOME="${HOME:-/root}"

RUNNER=/usr/local/bin/cfsm-tcpquality
LOCK=/tmp/cfsm-nodequality.lock
if [ "$#" -ne 0 ]; then
  echo "[ERROR] TQ installer takes no options; manual testing only" >&2
  exit 1
fi
if [ "$(id -u)" -ne 0 ]; then
  echo "[ERROR] Please run as root" >&2
  exit 1
fi
for cmd in bash curl jq sed grep awk date mktemp tr wc; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "[ERROR] Missing dependency: $cmd" >&2; exit 1; }
done
if [ ! -f /etc/config/cf-probe/config.conf ] &&
   [ ! -f /root/.cf-probe/config.conf ] &&
   [ ! -f "$HOME/.cf-probe/config.conf" ]; then
  echo "[ERROR] Install the CF probe first" >&2
  exit 1
fi
if [ -L "$RUNNER" ]; then
  echo "[ERROR] Refusing to replace a symbolic link" >&2
  exit 1
fi
if ! mkdir "$LOCK" 2>/dev/null; then
  echo "[ERROR] NQ/IPQuality/TQ test or installer already running" >&2
  exit 1
fi
RUNNER_TMP=""
trap 'if [ -n "$RUNNER_TMP" ]; then rm -f "$RUNNER_TMP"; fi; rmdir "$LOCK" 2>/dev/null || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
RUNNER_TMP=$(mktemp "$RUNNER.new.XXXXXX")
cat > "$RUNNER_TMP" <<'RUNNER_EOF'
#!/usr/bin/env bash
set -euo pipefail
umask 077
export HOME="${HOME:-/root}"
if [ "$(id -u)" -ne 0 ] || [ "$#" -ne 0 ]; then
  echo "[ERROR] Run the TQ runner as root without arguments" >&2
  exit 1
fi
LOG_FILE=/var/log/cfsm-tcpquality.log
# Shared with NQ and IPQuality to avoid concurrent tests on one host.
LOCK_DIR=/tmp/cfsm-nodequality.lock
TMP_DIR=""
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  echo "[$(date '+%F %T')] ERROR: NQ/IPQuality/TQ already running; skip" >> "$LOG_FILE"
  echo "[ERROR] Another quality test is running" >&2
  exit 1
fi
cleanup() {
  if [ -n "$TMP_DIR" ]; then rm -rf "$TMP_DIR" 2>/dev/null || true; fi
  rmdir "$LOCK_DIR" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

PROBE_CONFIG=""
for file in /etc/config/cf-probe/config.conf /root/.cf-probe/config.conf "$HOME/.cf-probe/config.conf"; do
  if [ -f "$file" ]; then PROBE_CONFIG="$file"; break; fi
done
if [ -z "$PROBE_CONFIG" ]; then
  echo "[ERROR] CF probe config not found" >&2
  exit 1
fi
read_config_value() {
  local key="$1" line value
  line="$(grep -m1 "^$key=" "$PROBE_CONFIG" || true)"
  value="${line#*=}"
  value="${value#\"}"
  value="${value%\"}"
  printf '%s' "$value"
}
SERVER_ID="$(read_config_value SERVER_ID)"
SECRET="$(read_config_value SECRET)"
WORKER_URL="$(read_config_value WORKER_URL)"
if [ -z "$SERVER_ID" ] || [ -z "$SECRET" ] || [ -z "$WORKER_URL" ]; then
  echo "[ERROR] Invalid CF probe configuration" >&2
  exit 1
fi
BASE_URL="${WORKER_URL%/}"
BASE_URL="${BASE_URL%/update}"
REPORT_ENDPOINT="$BASE_URL/api/tq-report"
TMP_DIR=$(mktemp -d /tmp/cfsm-tq-local.XXXXXX)
TQ_SCRIPT="$TMP_DIR/runTcpQuality.sh"
TMP_OUTPUT="$TMP_DIR/output.log"
CLEAN_OUTPUT="$TMP_DIR/clean.log"
LOCAL_REPORT="$TMP_DIR/report.txt"
PAYLOAD="$TMP_DIR/payload.json"
RESPONSE="$TMP_DIR/response.json"

echo "[$(date '+%F %T')] TcpQuality Guangdong IPv4 single-thread test started" >> "$LOG_FILE"
echo "[INFO] Guangdong IPv4 single-thread speedtest; log: $LOG_FILE"
if ! curl -fsSL --retry 3 --connect-timeout 15 --max-time 90 \
  https://raw.githubusercontent.com/ibsgss/TcpQuality/main/runTcpQuality.sh -o "$TQ_SCRIPT" ||
  ! bash -n "$TQ_SCRIPT"; then
  echo "[$(date '+%F %T')] ERROR: TcpQuality download or syntax check failed" >> "$LOG_FILE"
  exit 1
fi
# Only Guangdong three carriers. No public ranking/report upload, no staged qdisc option.
# The upstream rootfs wrapper owns and cleans its mounts.
set +e
TERM=xterm bash "$TQ_SCRIPT" --only-speedtest --province gd -v4 --no-rank-upload >"$TMP_OUTPUT" 2>&1
TEST_RC=$?
set -e
cat "$TMP_OUTPUT" >> "$LOG_FILE"
ESC=$(printf '\033')
LC_ALL=C tr '\r' '\n' < "$TMP_OUTPUT" |
  LC_ALL=C sed -E "s/$ESC\\[[0-?]*[ -/]*[@-~]//g" |
  LC_ALL=C tr -d '\000-\010\013\014\016-\037\177' > "$CLEAN_OUTPUT"

# The initial progress banner also says "单线程测速"; restart collection
# at each matching heading and accept only a complete final table.
awk '
  /^[[:space:]]*单线程测速[[:space:]]*$/ {buf="单线程测速\n"; collecting=1; next}
  collecting {
    if ($0 ~ /^[[:space:]]*注：代理速度由回程速度\+下载速度的短板决定。[[:space:]]*$/) {
      saved=buf "注：代理速度由回程速度+下载速度的短板决定。\n"
      collecting=0
    } else if ($0 !~ /^[[:space:]]*$/) {
      buf=buf $0 "\n"
    }
  }
  END {if (saved!="") printf "%s",saved; else exit 1}
' "$CLEAN_OUTPUT" > "$LOCAL_REPORT" || {
  echo "[$(date '+%F %T')] ERROR: no completed TQ table (exit=$TEST_RC)" >> "$LOG_FILE"
  exit 1
}
if [ "$(wc -c < "$LOCAL_REPORT")" -gt 32768 ]; then
  echo "[$(date '+%F %T')] ERROR: TQ report too large" >> "$LOG_FILE"
  exit 1
fi
if [ "$TEST_RC" -ne 0 ]; then
  echo "[$(date '+%F %T')] WARN: upstream exit=$TEST_RC; validating completed table" >> "$LOG_FILE"
fi
TESTED_AT=$(date +%s)
jq -n --arg id "$SERVER_ID" --arg secret "$SECRET" \
  --rawfile report_text "$LOCAL_REPORT" --argjson tested_at "$TESTED_AT" \
  '{id:$id,secret:$secret,report_text:$report_text,tested_at:$tested_at}' > "$PAYLOAD"
if curl -fsS --connect-timeout 15 --max-time 60 \
    -X POST "$REPORT_ENDPOINT" -H 'Content-Type: application/json' \
    --data-binary "@$PAYLOAD" -o "$RESPONSE" 2>>"$LOG_FILE" &&
    jq -e '.success == true and .report_mode == "local" and (.report_url | type == "string" and startswith("/api/tq-open?id="))' "$RESPONSE" >/dev/null; then
  REPORT_URL=$(jq -r '.report_url' "$RESPONSE")
  echo "[$(date '+%F %T')] uploaded: $REPORT_URL (local)" >> "$LOG_FILE"
  printf '%s\n' "$REPORT_URL"
else
  echo "[$(date '+%F %T')] ERROR: TQ report upload or validation failed" >> "$LOG_FILE"
  echo "[ERROR] Report upload failed; inspect $LOG_FILE" >&2
  exit 1
fi
RUNNER_EOF
bash -n "$RUNNER_TMP"
chmod 700 "$RUNNER_TMP"
if [ -f "$RUNNER" ]; then
  mkdir -p -m 700 /root/cfsm-nodequality-backups
  BACKUP=$(mktemp -d /root/cfsm-nodequality-backups/tq.XXXXXX)
  cp -p "$RUNNER" "$BACKUP/cfsm-tcpquality"
fi
mv -f "$RUNNER_TMP" "$RUNNER"
RUNNER_TMP=""
echo "[OK] TQ Guangdong IPv4 manual runner installed; existing schedules unchanged"
echo "Run: HOME=/root $RUNNER"
echo "Log: /var/log/cfsm-tcpquality.log"
