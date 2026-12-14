#!/usr/bin/env bash
set -euo pipefail
umask 077
export HOME="${HOME:-/root}"

RUNNER=/usr/local/bin/cfsm-tcpquality
LOCK=/tmp/cfsm-nodequality.lock
SERVICE=/etc/systemd/system/cfsm-tcpquality.service
TIMER=/etc/systemd/system/cfsm-tcpquality.timer
CRON_FILE=/etc/cron.d/cfsm-tcpquality
BUSYBOX_CRON=/etc/crontabs/root
if [ "$#" -ne 0 ]; then
  echo "[ERROR] TQ installer takes no options" >&2
  exit 1
fi
if [ "$(id -u)" -ne 0 ]; then
  echo "[ERROR] Please run as root" >&2
  exit 1
fi
for cmd in bash curl jq sed grep awk date mktemp tr wc install; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "[ERROR] Missing dependency: $cmd" >&2; exit 1; }
done
if [ ! -f /etc/config/cf-probe/config.conf ] &&
   [ ! -f /root/.cf-probe/config.conf ] &&
   [ ! -f "$HOME/.cf-probe/config.conf" ]; then
  echo "[ERROR] Install the CF probe first" >&2
  exit 1
fi
# Choose a scheduler before installing anything. Never start a second cron daemon.
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  SCHEDULER=systemd
elif [ -d /etc/crontabs ] && command -v pidof >/dev/null 2>&1 && pidof crond >/dev/null 2>&1; then
  SCHEDULER=busybox
elif [ -d /etc/cron.d ] && command -v pidof >/dev/null 2>&1 && pidof cron >/dev/null 2>&1; then
  SCHEDULER=cron
else
  echo "[ERROR] No running systemd or supported cron daemon; enable your existing scheduler first" >&2
  exit 1
fi
for file in "$RUNNER" "$SERVICE" "$TIMER" "$CRON_FILE"; do
  if [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then
    echo "[ERROR] Refusing to replace non-regular file: $file" >&2
    exit 1
  fi
done
if [ -L "$BUSYBOX_CRON" ] || { [ -e "$BUSYBOX_CRON" ] && [ ! -f "$BUSYBOX_CRON" ]; }; then
  echo "[ERROR] Refusing to edit non-regular file: $BUSYBOX_CRON" >&2
  exit 1
fi
if ! mkdir "$LOCK" 2>/dev/null; then
  echo "[ERROR] NQ/IPQuality/TQ test or installer already running" >&2
  exit 1
fi
RUNNER_TMP=""
SCHEDULE_TMP=""
trap 'if [ -n "$RUNNER_TMP" ]; then rm -f "$RUNNER_TMP"; fi; if [ -n "$SCHEDULE_TMP" ]; then rm -rf "$SCHEDULE_TMP"; fi; rmdir "$LOCK" 2>/dev/null || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
RUNNER_TMP=$(mktemp "$RUNNER.new.XXXXXX")
cat > "$RUNNER_TMP" <<'RUNNER_EOF'
#!/usr/bin/env bash
set -euo pipefail
umask 077
export HOME="${HOME:-/root}"
if [ "$(id -u)" -ne 0 ]; then
  echo "[ERROR] Run the TQ runner as root" >&2
  exit 1
fi
SCHEDULED=0
case "$#" in
  0) ;;
  1) if [ "$1" = "--scheduled" ]; then SCHEDULED=1; else echo "[ERROR] Unknown argument" >&2; exit 1; fi ;;
  *) echo "[ERROR] Unknown arguments" >&2; exit 1 ;;
esac
LOG_FILE=/var/log/cfsm-tcpquality.log
STATE_DIR=/var/lib/cfsm-tcpquality
LAST_ATTEMPT="$STATE_DIR/last-scheduled-attempt"
BJ_MONTH=""
# POSIX timezone syntax also works on minimal images with no tzdata.
if [ "$SCHEDULED" -eq 1 ]; then
  BJ_DAY=$(TZ=CST-8 date '+%d')
  BJ_HOUR=$(TZ=CST-8 date '+%H')
  BJ_MONTH=$(TZ=CST-8 date '+%Y%m')
  if [ "$BJ_DAY" != 01 ] || [ "$BJ_HOUR" != 05 ]; then exit 0; fi
  mkdir -p -m 700 "$STATE_DIR"
fi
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

# Check state while holding the shared test lock. An already-started
# scheduled speedtest is not repeated after a failure, to conserve traffic.
if [ "$SCHEDULED" -eq 1 ] &&
   [ -f "$LAST_ATTEMPT" ] &&
   [ "$(cat "$LAST_ATTEMPT")" = "$BJ_MONTH" ]; then
  echo "[$(date '+%F %T')] Monthly TQ already attempted; skip" >> "$LOG_FILE"
  exit 0
fi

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
TQ_CORE="$TMP_DIR/runTcpQuality-core.sh"
TQ_ROOTFS="$TMP_DIR/runTcpQuality-rootfs.sh"
TMP_OUTPUT="$TMP_DIR/output.log"
LOCAL_REPORT="$TMP_DIR/report.txt"
PAYLOAD="$TMP_DIR/payload.json"
RESPONSE="$TMP_DIR/response.json"
CSV_DIR="$TMP_DIR/csv"
mkdir -m 700 "$CSV_DIR"

echo "[$(date '+%F %T')] Preparing TcpQuality Guangdong dual-stack test" >> "$LOG_FILE"
echo "[INFO] Guangdong dual-stack TCP quality, single-thread speedtest and international interconnect; log: $LOG_FILE"
RAW_BASE=https://raw.githubusercontent.com/ibsgss/TcpQuality/main
for file in runTcpQuality.sh runTcpQuality-core.sh runTcpQuality-rootfs.sh; do
  if ! curl -fsSL --retry 3 --connect-timeout 15 --max-time 120 \
      "$RAW_BASE/$file" -o "$TMP_DIR/$file" || ! bash -n "$TMP_DIR/$file"; then
    echo "[$(date '+%F %T')] ERROR: TcpQuality download or syntax check failed: $file" >> "$LOG_FILE"
    exit 1
  fi
done

# CFSM scope adapter. Upstream province filtering disables Apple speedtests;
# enable those for this explicit Guangdong run, retain Shenzhen IPv6 only,
# and skip the extra IPv4 large-packet suite. Never silently run a nationwide
# speedtest if the upstream function/anchors change.
awk '
  $0 == "speedtest_group_specs() {" {
    print
    print "  printf \"%s\\n\" \"广东|cn-guangzhou|unlimited\""
    print "  return 0"
    f++; next
  }
  $0 == "speedtest_applecdn_tests_enabled() {" {
    print
    print "  [ \"$SPEEDTEST_APPLECDN_ENABLED\" = \"1\" ]"
    print "  return $?"
    a++; next
  }
  $0 == "      重庆) label=\"重庆移动\" ;;" {
    print "      重庆) continue ;;"
    b++; next
  }
  $0 == "  if [ \"$ipv4_enabled\" -eq 1 ] && [ \"$test_cdn\" -eq 1 ]; then" {
    print "  if false; then # CFSM: omit extra IPv4 large packet suite"
    c++; next
  }
  $0 == "  SPEEDTEST_ROWS+=(\"IPv6;${values[0]};${values[1]};\")" {
    print "  SPEEDTEST_ROWS+=(\"IPv6;${values[0]};${values[1]:-};\")"
    d++; next
  }
  $0 == "        SPEEDTEST_ROWS+=(\"IPv6;${ipv6_values[0]};${ipv6_values[1]};\")" {
    print "        SPEEDTEST_ROWS+=(\"IPv6;${ipv6_values[0]};${ipv6_values[1]:-};\")"
    e++; next
  }
  { print }
  END {if (a!=1 || b!=1 || c!=1 || d!=1 || e!=1 || f!=1) exit 1}
' "$TQ_CORE" > "$TMP_DIR/core-adapted.sh" &&
bash -n "$TMP_DIR/core-adapted.sh" || {
  echo "[$(date '+%F %T')] ERROR: upstream scope adapter changed; refusing wider tests" >> "$LOG_FILE"
  exit 1
}
mv -f "$TMP_DIR/core-adapted.sh" "$TQ_CORE"

if [ "$SCHEDULED" -eq 1 ]; then
  ATTEMPT_TMP=$(mktemp "$STATE_DIR/.attempt.XXXXXX")
  printf '%s\n' "$BJ_MONTH" > "$ATTEMPT_TMP"
  mv -f "$ATTEMPT_TMP" "$LAST_ATTEMPT"
fi
echo "[$(date '+%F %T')] TcpQuality Guangdong dual-stack test started" >> "$LOG_FILE"
# Use the upstream rootfs output export rather than scraping the terminal.
# The normal Guangdong v6 probe supplies TCP quality, not fabricated bandwidth.
# Do not allow staged qdisc changes or third-party report/rank uploads.
set +e
TERM=xterm TCPQUALITY_RAW_BASE="$RAW_BASE" TCPQUALITY_OUTPUT_DIR="$CSV_DIR" \
  bash "$TQ_SCRIPT" --province gd --speedtest --intl --no-rank-upload >"$TMP_OUTPUT" 2>&1
TEST_RC=$?
set -e
cat "$TMP_OUTPUT" >> "$LOG_FILE"

shopt -s nullglob
CSV_FILES=("$CSV_DIR"/zstatic_nping_*.csv)
shopt -u nullglob
if [ "${#CSV_FILES[@]}" -ne 1 ] || [ ! -s "${CSV_FILES[0]:-}" ]; then
  echo "[$(date '+%F %T')] ERROR: no unique completed TQ CSV (exit=$TEST_RC)" >> "$LOG_FILE"
  exit 1
fi
if [ "$(wc -c < "${CSV_FILES[0]}")" -gt 131072 ]; then
  echo "[$(date '+%F %T')] ERROR: TQ report too large" >> "$LOG_FILE"
  exit 1
fi
# D1 normalizes only the requested rows, removing destination IPs and
# unrelated raw fields. The original CSV never gets stored in D1.
printf '%s\n' 'CFSM TQ CSV v2' > "$LOCAL_REPORT"
cat "${CSV_FILES[0]}" >> "$LOCAL_REPORT"
if [ "$TEST_RC" -ne 0 ]; then
  echo "[$(date '+%F %T')] WARN: upstream exit=$TEST_RC; validating completed CSV" >> "$LOG_FILE"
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
mkdir -p -m 700 /root/cfsm-nodequality-backups
BACKUP=$(mktemp -d /root/cfsm-nodequality-backups/tq.XXXXXX)
for file in "$RUNNER" "$SERVICE" "$TIMER" "$CRON_FILE"; do
  if [ -f "$file" ]; then cp -p "$file" "$BACKUP/$(basename "$file")"; fi
done
if [ -f "$BUSYBOX_CRON" ]; then cp -p "$BUSYBOX_CRON" "$BACKUP/busybox-root.cron"; fi
mv -f "$RUNNER_TMP" "$RUNNER"
RUNNER_TMP=""

# Only edit our dedicated TQ scheduler; all NQ and user cron entries remain.
SCHEDULE_TMP=$(mktemp -d)
if [ "$SCHEDULER" = systemd ]; then
  cat > "$SCHEDULE_TMP/cfsm-tcpquality.service" <<'UNIT_EOF'
[Unit]
Description=CF Server Monitor TcpQuality Guangdong and international tests
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/cfsm-tcpquality --scheduled
TimeoutStartSec=45min
Nice=10
UNIT_EOF
  cat > "$SCHEDULE_TMP/cfsm-tcpquality.timer" <<'TIMER_EOF'
[Unit]
Description=Run TcpQuality monthly on day 1 at 05:00 Asia/Shanghai

[Timer]
OnCalendar=*-*-01 05:00:00 Asia/Shanghai
Persistent=false
AccuracySec=1min

[Install]
WantedBy=timers.target
TIMER_EOF
  install -m 644 "$SCHEDULE_TMP/cfsm-tcpquality.service" "$SERVICE"
  install -m 644 "$SCHEDULE_TMP/cfsm-tcpquality.timer" "$TIMER"
  systemctl daemon-reload
  systemctl enable cfsm-tcpquality.timer
  systemctl restart cfsm-tcpquality.timer
  rm -f "$CRON_FILE"
elif [ "$SCHEDULER" = cron ]; then
  cat > "$SCHEDULE_TMP/cfsm-tcpquality.cron" <<EOF
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
*/10 * * * * root $RUNNER --scheduled # CFSM_TCPQUALITY
EOF
  install -m 644 "$SCHEDULE_TMP/cfsm-tcpquality.cron" "$CRON_FILE"
else
  # Filter only our own end-of-line marker, including paused copies.
  # BusyBox crond reloads a changed root crontab automatically.
  if [ -f "$BUSYBOX_CRON" ]; then
    sed '/# CFSM_TCPQUALITY[[:space:]]*$/d' "$BUSYBOX_CRON" > "$SCHEDULE_TMP/busybox.cron"
  else
    : > "$SCHEDULE_TMP/busybox.cron"
  fi
  printf '%s\n' "*/10 * * * * $RUNNER --scheduled # CFSM_TCPQUALITY" >> "$SCHEDULE_TMP/busybox.cron"
  install -m 600 "$SCHEDULE_TMP/busybox.cron" "$BUSYBOX_CRON"
  rm -f "$CRON_FILE"
fi
if [ "$SCHEDULER" != busybox ] && [ -f "$BUSYBOX_CRON" ] &&
   grep -Eq '# CFSM_TCPQUALITY[[:space:]]*$' "$BUSYBOX_CRON"; then
  sed '/# CFSM_TCPQUALITY[[:space:]]*$/d' "$BUSYBOX_CRON" > "$SCHEDULE_TMP/busybox.clean"
  install -m 600 "$SCHEDULE_TMP/busybox.clean" "$BUSYBOX_CRON"
fi
echo "[OK] TQ Guangdong dual-stack monthly schedule: 1st at 05:00 Asia/Shanghai ($SCHEDULER)"
echo "[INFO] At most one automatic speedtest attempt per month. Manual tests remain available."
echo "[INFO] Existing NQ/IPQuality schedules unchanged. Backups: $BACKUP"
if [ "$SCHEDULER" = systemd ]; then
  systemctl list-timers --all cfsm-tcpquality.timer --no-pager || true
else
  echo "[INFO] Cron checks every 10 minutes; only runs on day 1 during the 05:00 hour."
fi
echo "Run: HOME=/root $RUNNER"
echo "Log: /var/log/cfsm-tcpquality.log"
