#!/usr/bin/env bash
set -euo pipefail

export HOME="${HOME:-/root}"
RUNNER_ONLY=0
MONTHLY_UPGRADE=0
case "$#" in
  0) ;;
  1) case "$1" in
       --runner-only) RUNNER_ONLY=1 ;;
       --monthly-upgrade) RUNNER_ONLY=1; MONTHLY_UPGRADE=1 ;;
       *) echo "[ERROR] Unsupported option: $1" >&2; exit 1 ;;
     esac ;;
  *) echo "[ERROR] Unsupported options" >&2; exit 1 ;;
esac
RUNNER=/usr/local/bin/cfsm-nodequality
SERVICE=/etc/systemd/system/cfsm-nodequality.service
TIMER=/etc/systemd/system/cfsm-nodequality.timer
CRON_FILE=/etc/cron.d/cfsm-nodequality
BUSYBOX_CRON=/etc/crontabs/root

if [ "$(id -u)" -ne 0 ]; then
  echo "[ERROR] 请使用 root 运行：sudo bash nq-install.sh" >&2
  exit 1
fi

for cmd in bash curl grep sed awk jq mktemp; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "[ERROR] 缺少依赖：$cmd" >&2
    exit 1
  }
done

find_probe_config() {
  for file in \
    /etc/config/cf-probe/config.conf \
    /root/.cf-probe/config.conf \
    "$HOME/.cf-probe/config.conf"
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
  echo "[ERROR] 没找到新 CF 探针配置 config.conf。请先安装 cf-probe。" >&2
  exit 1
fi

# In-place upgrade preserves the timer, cron files, agent and state.
if [ -L "$RUNNER" ]; then
  echo "[ERROR] Refusing to replace a symbolic link" >&2
  exit 1
fi
if [ "$RUNNER_ONLY" -eq 1 ] && { [ ! -f "$RUNNER" ] || ! grep -Fq 'NodeQuality test started' "$RUNNER"; }; then
  echo "[ERROR] No compatible installed full NodeQuality runner" >&2
  exit 1
fi
INSTALL_LOCK=/tmp/cfsm-nodequality.lock
if ! mkdir "$INSTALL_LOCK" 2>/dev/null; then
  echo "[ERROR] A test or installer is already running" >&2
  exit 1
fi
RUNNER_TMP=""
TIMER_TMP=""
trap 'if [ -n "$RUNNER_TMP" ]; then rm -f "$RUNNER_TMP"; fi; if [ -n "$TIMER_TMP" ]; then rm -f "$TIMER_TMP"; fi; rmdir "$INSTALL_LOCK" 2>/dev/null || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Only migrate the standard full-NodeQuality timer or a managed fallback cron.
# Do not enable a disabled timer, resume paused cron, or touch IPQuality.
SYSTEMD_RUNNING=0
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  SYSTEMD_RUNNING=1
fi
if [ "$MONTHLY_UPGRADE" -eq 1 ]; then
  if [ -e "$TIMER" ] || [ -L "$TIMER" ]; then
    if [ ! -f "$TIMER" ] || [ -L "$TIMER" ] ||
       [ "$(grep -c '^[[:space:]]*OnCalendar=' "$TIMER" || true)" -ne 1 ] ||
       ! grep -Eq '^OnCalendar=\*-\*-01(,15)? 03:00:00 Asia/Shanghai
cat > "$RUNNER_TMP" <<'RUNNER_EOF'
#!/usr/bin/env bash
set -u
umask 077
export HOME="${HOME:-/root}"

TMP_DIR=""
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
    "$HOME/.cf-probe/config.conf"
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
  if [ -n "$TMP_DIR" ]; then rm -rf "$TMP_DIR" 2>/dev/null || true; fi
  rmdir "$LOCK_DIR" 2>/dev/null || true
}

mkdir -p "$STATE_DIR"

# 非 systemd 的 cron 每 10 分钟唤醒一次；完整 NQ 仅在北京时间每月 1 日 03 点执行。
# POSIX TZ 写法 CST-8 不依赖 /usr/share/zoneinfo，可兼容精简系统。
if [ "$SCHEDULED" -eq 1 ]; then
  BJ_DAY="$(TZ='CST-8' date '+%d')"
  BJ_HOUR="$(TZ='CST-8' date '+%H')"
  BJ_STAMP="$(TZ='CST-8' date '+%Y%m%d')"
  if [ "$BJ_DAY" != "01" ] || [ "$BJ_HOUR" != "03" ]; then
    exit 0
  fi
  if [ -f "$LAST_RUN_FILE" ] && [ "$(cat "$LAST_RUN_FILE" 2>/dev/null || true)" = "$BJ_STAMP" ]; then
    exit 0
  fi
fi

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  echo "[$(date '+%F %T')] NodeQuality already running; skip." >> "$LOG_FILE"
  exit 0
fi
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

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
TMP_DIR="$(mktemp -d /tmp/cfsm-nq-local.XXXXXX)" || exit 1
TMP_OUTPUT="$TMP_DIR/nodequality.log"
LOCAL_REPORT="$TMP_DIR/report.txt"
PAYLOAD_FILE="$TMP_DIR/payload.json"
RESPONSE_FILE="$TMP_DIR/response.json"
NQ_SCRIPT="$TMP_DIR/NodeQuality.sh"
CAPTURE_SCRIPT="$TMP_DIR/NodeQuality-capture.sh"
export CFSM_NQ_CAPTURE="$TMP_DIR/captured"
mkdir -p "$CFSM_NQ_CAPTURE" || exit 1

{
  echo
  echo "============================================================"
  echo "[$(date '+%F %T')] NodeQuality test started"
  echo "server_id=$SERVER_ID"
} >> "$LOG_FILE"

# Keep the official source and existing test choices (hardware, IP, low-data
# network and return routes). Capture the upstream result logs before cleanup.
if ! command -v jq >/dev/null 2>&1; then
  echo "[$(date '+%F %T')] ERROR: jq is required" >> "$LOG_FILE"
  exit 1
fi
if ! curl -fsSL --retry 3 --connect-timeout 15 --max-time 90 \
    https://run.NodeQuality.com -o "$NQ_SCRIPT" >> "$LOG_FILE" 2>&1 ||
   ! bash -n "$NQ_SCRIPT"; then
  echo "[$(date '+%F %T')] ERROR: NodeQuality download or syntax check failed" >> "$LOG_FILE"
  exit 1
fi

cat > "$TMP_DIR/capture.inc" <<'CAPTURE_EOF'
    # CFSM capture: the private destination is outside the upstream BenchOS tree.
    if [ -n "$CFSM_NQ_CAPTURE" ] && [ -d "$CFSM_NQ_CAPTURE" ]; then
        for _cfsm_log in header_info.log hardware_quality.log ip_quality.log net_quality.log backroute_trace.log; do
            if [ -f "$result_directory/$_cfsm_log" ]; then
                cp -- "$result_directory/$_cfsm_log" "$CFSM_NQ_CAPTURE/$_cfsm_log" || true
            fi
        done
    fi
CAPTURE_EOF

# Only instrument the audited single upload_result invocation. On upstream
# layout changes, run the original script and retain its external report.
if awk -v hook="$TMP_DIR/capture.inc" '
/^[[:space:]]+upload_result[[:space:]]*$/ {
    while ((getline line < hook) > 0) print line
    close(hook)
    n++
}
{print}
END {if (n != 1) exit 1}
' "$NQ_SCRIPT" > "$CAPTURE_SCRIPT" && bash -n "$CAPTURE_SCRIPT"; then
  TEST_SCRIPT="$CAPTURE_SCRIPT"
else
  echo "[$(date '+%F %T')] WARN: upstream capture hook unavailable; using official external report fallback" >> "$LOG_FILE"
  TEST_SCRIPT="$NQ_SCRIPT"
fi

set +e
printf 'y\ny\nl\ny\n' | bash "$TEST_SCRIPT" > "$TMP_OUTPUT" 2>&1
TEST_RC=$?
set -e

cat "$TMP_OUTPUT" >> "$LOG_FILE"
REPORT_URL="$(grep -Eio 'https://(www\.)?nodequality\.com/r/[A-Za-z0-9_-]+' "$TMP_OUTPUT" | tail -n 1 || true)"
TESTED_AT="$(date +%s)"

# Assemble actual component logs, not the mixed interactive console transcript.
# A missing section is explicitly labeled. Strip control characters; never
# include the upstream JSON, config, or credentials in the uploaded report.
ESC=$(printf '\033')
clean_report() {
  LC_ALL=C tr '\r' '\n' < "$1" |
    LC_ALL=C sed -E "s/$ESC\\[[0-?]*[ -/]*[@-~]//g" |
    LC_ALL=C tr -d '\000-\010\013\014\016-\037\177'
}

append_section() {
  printf '\n=== CFSM NQ: %s ===\n' "$1"
  if [ -s "$CFSM_NQ_CAPTURE/$2" ]; then
    clean_report "$CFSM_NQ_CAPTURE/$2" > "$TMP_DIR/section-clean.txt"
    if grep -q '[^[:space:]]' "$TMP_DIR/section-clean.txt"; then
      cat "$TMP_DIR/section-clean.txt"
      printf '\n'
      return
    fi
  fi
  printf '[未采集到该分区的输出]\n'
}

LOCAL_VALID=0
if [ -s "$CFSM_NQ_CAPTURE/ip_quality.log" ]; then
  clean_report "$CFSM_NQ_CAPTURE/ip_quality.log" > "$TMP_DIR/ip-check.txt"
  if grep -Eiq 'IP质量体检报告|IP QUALITY CHECK REPORT' "$TMP_DIR/ip-check.txt" &&
     grep -Eiq '黑名单检测|BLACKLIST' "$TMP_DIR/ip-check.txt"; then
    {
      printf 'NodeQuality 本地综合报告\n'
      append_section HEADER header_info.log
      append_section HARDWARE hardware_quality.log
      append_section IP ip_quality.log
      append_section NETWORK net_quality.log
      append_section ROUTE backroute_trace.log
      printf '\n=== CFSM NQ: END ===\n'
    } > "$LOCAL_REPORT"
    if [ "$(wc -c < "$LOCAL_REPORT")" -le 196608 ]; then
      LOCAL_VALID=1
    fi
  fi
fi

if [ "$LOCAL_VALID" -eq 1 ]; then
  echo "[$(date '+%F %T')] Local-first NodeQuality report" >> "$LOG_FILE"
  jq -n --arg id "$SERVER_ID" --arg secret "$SECRET" \
    --rawfile report_text "$LOCAL_REPORT" --arg report_url "$REPORT_URL" \
    --argjson tested_at "$TESTED_AT" \
    '{id:$id,secret:$secret,report_text:$report_text,report_url:$report_url,tested_at:$tested_at}' > "$PAYLOAD_FILE"
elif [ -n "$REPORT_URL" ]; then
  echo "[$(date '+%F %T')] WARN: full local report unavailable; using external backup" >> "$LOG_FILE"
  jq -n --arg id "$SERVER_ID" --arg secret "$SECRET" \
    --arg report_url "$REPORT_URL" --argjson tested_at "$TESTED_AT" \
    '{id:$id,secret:$secret,report_url:$report_url,tested_at:$tested_at}' > "$PAYLOAD_FILE"
else
  echo "[$(date '+%F %T')] ERROR: no valid local or external NodeQuality report (exit=$TEST_RC)" >> "$LOG_FILE"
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
  echo "[$(date '+%F %T')] ERROR: failed to upload NodeQuality report to $REPORT_ENDPOINT" >> "$LOG_FILE"
  exit 1
fi
RUNNER_EOF

bash -n "$RUNNER_TMP"
chmod 700 "$RUNNER_TMP"
if [ -f "$RUNNER" ]; then
  mkdir -p -m 700 /root/cfsm-nodequality-backups
  BACKUP=$(mktemp -d /root/cfsm-nodequality-backups/local-report.XXXXXX)
  cp -p "$RUNNER" "$BACKUP/cfsm-nodequality"
  if [ -n "$TIMER_TMP" ]; then
    cp -p "$TIMER" "$BACKUP/cfsm-nodequality.timer"
  fi
  echo "[INFO] Backup: $BACKUP/cfsm-nodequality"
fi
mv -f "$RUNNER_TMP" "$RUNNER"
RUNNER_TMP=""
if [ "$MONTHLY_UPGRADE" -eq 1 ]; then
  if [ -n "$TIMER_TMP" ]; then
    mv -f "$TIMER_TMP" "$TIMER"
    TIMER_TMP=""
    if [ "$SYSTEMD_RUNNING" -eq 1 ]; then
      systemctl daemon-reload
      systemctl try-restart cfsm-nodequality.timer
      systemctl list-timers --all cfsm-nodequality.timer --no-pager || true
    fi
  fi
  echo "[OK] Full NodeQuality monthly schedule: 1st at 03:00 Asia/Shanghai"
  echo "[INFO] Existing enabled/paused state and CF agent preserved."
  exit 0
fi
if [ "$RUNNER_ONLY" -eq 1 ]; then
  echo "[OK] Existing NodeQuality runner updated; timer/cron files and CF agent unchanged."
  exit 0
fi

# 清掉旧的 fallback cron 标记，便于重复运行安装器。
if [ -f "$BUSYBOX_CRON" ]; then
  sed -i '/# CFSM_NODEQUALITY$/d;/cfsm-nodequality --scheduled/d' "$BUSYBOX_CRON" 2>/dev/null || true
fi

if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  cat > "$SERVICE" <<EOF
[Unit]
Description=CF Server Monitor NodeQuality test
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$RUNNER
TimeoutStartSec=45min
Nice=10
EOF

  cat > "$TIMER" <<'EOF'
[Unit]
Description=Run NodeQuality on the 1st at 03:00 Asia/Shanghai

[Timer]
OnCalendar=*-*-01 03:00:00 Asia/Shanghai
Persistent=true
AccuracySec=1min

[Install]
WantedBy=timers.target
EOF

  systemctl daemon-reload
  systemctl enable --now cfsm-nodequality.timer
  rm -f "$CRON_FILE"

  echo "[OK] NodeQuality 定时任务已安装（systemd）"
  echo "     时间：每月 1 日，北京时间 03:00"
  systemctl list-timers cfsm-nodequality.timer --no-pager || true
elif [ -d /etc/cron.d ]; then
  cat > "$CRON_FILE" <<EOF
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
*/10 * * * * root $RUNNER --scheduled
EOF
  chmod 644 "$CRON_FILE"

  echo "[OK] NodeQuality 定时任务已安装（cron.d fallback）"
  echo "     脚本每 10 分钟检查一次，仅在北京时间每月 1 日 03 点真正执行。"
elif [ -d /etc/crontabs ]; then
  touch "$BUSYBOX_CRON"
  printf '%s\n' "*/10 * * * * $RUNNER --scheduled # CFSM_NODEQUALITY" >> "$BUSYBOX_CRON"
  chmod 600 "$BUSYBOX_CRON" 2>/dev/null || true

  echo "[OK] NodeQuality 定时任务已安装（BusyBox cron fallback）"
  echo "     脚本每 10 分钟检查一次，仅在北京时间每月 1 日 03 点真正执行。"
else
  echo "[ERROR] 未检测到 systemd 或 cron，无法创建定时任务。" >&2
  exit 1
fi

echo "[INFO] cf-probe 配置：$PROBE_CONFIG"
echo "[INFO] 执行脚本：$RUNNER"
echo "[INFO] 日志：/var/log/cfsm-nodequality.log"
echo
echo "立即测试一次："
echo "  $RUNNER"
echo
echo "查看日志："
echo "  tail -n 80 /var/log/cfsm-nodequality.log"
 "$TIMER"; then
      echo "[ERROR] Unknown/custom timer; refusing to overwrite schedule" >&2
      exit 1
    fi
    if [ "$SYSTEMD_RUNNING" -eq 1 ]; then
      FRAGMENT="$(systemctl show cfsm-nodequality.timer -p FragmentPath --value)"
      DROPINS="$(systemctl show cfsm-nodequality.timer -p DropInPaths --value)"
      if [ "$FRAGMENT" != "$TIMER" ] || [ -n "$DROPINS" ]; then
        echo "[ERROR] Custom timer path or drop-ins detected; inspect before migrating" >&2
        exit 1
      fi
    fi
    TIMER_TMP=$(mktemp "$TIMER.new.XXXXXX")
    cp -p "$TIMER" "$TIMER_TMP"
    sed -e 's/^OnCalendar=\*-\*-01,15 03:00:00 Asia\/Shanghai$/OnCalendar=*-*-01 03:00:00 Asia\/Shanghai/' \
        -e 's/Run NodeQuality on the 1st and 15th at 03:00/Run NodeQuality on the 1st at 03:00/' \
        "$TIMER" > "$TIMER_TMP"
  elif ! grep -Fq "$RUNNER --scheduled" "$CRON_FILE" 2>/dev/null &&
       ! grep -Fq "$RUNNER --scheduled" "$BUSYBOX_CRON" 2>/dev/null; then
    echo "[ERROR] No standard full NodeQuality schedule found; inspect existing tasks" >&2
    exit 1
  fi
fi

RUNNER_TMP=$(mktemp "$RUNNER.new.XXXXXX")
cat > "$RUNNER_TMP" <<'RUNNER_EOF'
#!/usr/bin/env bash
set -u
umask 077
export HOME="${HOME:-/root}"

TMP_DIR=""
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
    "$HOME/.cf-probe/config.conf"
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
  if [ -n "$TMP_DIR" ]; then rm -rf "$TMP_DIR" 2>/dev/null || true; fi
  rmdir "$LOCK_DIR" 2>/dev/null || true
}

mkdir -p "$STATE_DIR"

# 非 systemd 的 cron 每 10 分钟唤醒一次；真正执行时间仍只允许北京时间 1/15 日 03 点。
# POSIX TZ 写法 CST-8 不依赖 /usr/share/zoneinfo，可兼容精简系统。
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
  echo "[$(date '+%F %T')] NodeQuality already running; skip." >> "$LOG_FILE"
  exit 0
fi
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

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
TMP_DIR="$(mktemp -d /tmp/cfsm-nq-local.XXXXXX)" || exit 1
TMP_OUTPUT="$TMP_DIR/nodequality.log"
LOCAL_REPORT="$TMP_DIR/report.txt"
PAYLOAD_FILE="$TMP_DIR/payload.json"
RESPONSE_FILE="$TMP_DIR/response.json"
NQ_SCRIPT="$TMP_DIR/NodeQuality.sh"
CAPTURE_SCRIPT="$TMP_DIR/NodeQuality-capture.sh"
export CFSM_NQ_CAPTURE="$TMP_DIR/captured"
mkdir -p "$CFSM_NQ_CAPTURE" || exit 1

{
  echo
  echo "============================================================"
  echo "[$(date '+%F %T')] NodeQuality test started"
  echo "server_id=$SERVER_ID"
} >> "$LOG_FILE"

# Keep the official source and existing test choices (hardware, IP, low-data
# network and return routes). Capture the upstream result logs before cleanup.
if ! command -v jq >/dev/null 2>&1; then
  echo "[$(date '+%F %T')] ERROR: jq is required" >> "$LOG_FILE"
  exit 1
fi
if ! curl -fsSL --retry 3 --connect-timeout 15 --max-time 90 \
    https://run.NodeQuality.com -o "$NQ_SCRIPT" >> "$LOG_FILE" 2>&1 ||
   ! bash -n "$NQ_SCRIPT"; then
  echo "[$(date '+%F %T')] ERROR: NodeQuality download or syntax check failed" >> "$LOG_FILE"
  exit 1
fi

cat > "$TMP_DIR/capture.inc" <<'CAPTURE_EOF'
    # CFSM capture: the private destination is outside the upstream BenchOS tree.
    if [ -n "$CFSM_NQ_CAPTURE" ] && [ -d "$CFSM_NQ_CAPTURE" ]; then
        for _cfsm_log in header_info.log hardware_quality.log ip_quality.log net_quality.log backroute_trace.log; do
            if [ -f "$result_directory/$_cfsm_log" ]; then
                cp -- "$result_directory/$_cfsm_log" "$CFSM_NQ_CAPTURE/$_cfsm_log" || true
            fi
        done
    fi
CAPTURE_EOF

# Only instrument the audited single upload_result invocation. On upstream
# layout changes, run the original script and retain its external report.
if awk -v hook="$TMP_DIR/capture.inc" '
/^[[:space:]]+upload_result[[:space:]]*$/ {
    while ((getline line < hook) > 0) print line
    close(hook)
    n++
}
{print}
END {if (n != 1) exit 1}
' "$NQ_SCRIPT" > "$CAPTURE_SCRIPT" && bash -n "$CAPTURE_SCRIPT"; then
  TEST_SCRIPT="$CAPTURE_SCRIPT"
else
  echo "[$(date '+%F %T')] WARN: upstream capture hook unavailable; using official external report fallback" >> "$LOG_FILE"
  TEST_SCRIPT="$NQ_SCRIPT"
fi

set +e
printf 'y\ny\nl\ny\n' | bash "$TEST_SCRIPT" > "$TMP_OUTPUT" 2>&1
TEST_RC=$?
set -e

cat "$TMP_OUTPUT" >> "$LOG_FILE"
REPORT_URL="$(grep -Eio 'https://(www\.)?nodequality\.com/r/[A-Za-z0-9_-]+' "$TMP_OUTPUT" | tail -n 1 || true)"
TESTED_AT="$(date +%s)"

# Assemble actual component logs, not the mixed interactive console transcript.
# A missing section is explicitly labeled. Strip control characters; never
# include the upstream JSON, config, or credentials in the uploaded report.
ESC=$(printf '\033')
clean_report() {
  LC_ALL=C tr '\r' '\n' < "$1" |
    LC_ALL=C sed -E "s/$ESC\\[[0-?]*[ -/]*[@-~]//g" |
    LC_ALL=C tr -d '\000-\010\013\014\016-\037\177'
}

append_section() {
  printf '\n=== CFSM NQ: %s ===\n' "$1"
  if [ -s "$CFSM_NQ_CAPTURE/$2" ]; then
    clean_report "$CFSM_NQ_CAPTURE/$2" > "$TMP_DIR/section-clean.txt"
    if grep -q '[^[:space:]]' "$TMP_DIR/section-clean.txt"; then
      cat "$TMP_DIR/section-clean.txt"
      printf '\n'
      return
    fi
  fi
  printf '[未采集到该分区的输出]\n'
}

LOCAL_VALID=0
if [ -s "$CFSM_NQ_CAPTURE/ip_quality.log" ]; then
  clean_report "$CFSM_NQ_CAPTURE/ip_quality.log" > "$TMP_DIR/ip-check.txt"
  if grep -Eiq 'IP质量体检报告|IP QUALITY CHECK REPORT' "$TMP_DIR/ip-check.txt" &&
     grep -Eiq '黑名单检测|BLACKLIST' "$TMP_DIR/ip-check.txt"; then
    {
      printf 'NodeQuality 本地综合报告\n'
      append_section HEADER header_info.log
      append_section HARDWARE hardware_quality.log
      append_section IP ip_quality.log
      append_section NETWORK net_quality.log
      append_section ROUTE backroute_trace.log
      printf '\n=== CFSM NQ: END ===\n'
    } > "$LOCAL_REPORT"
    if [ "$(wc -c < "$LOCAL_REPORT")" -le 196608 ]; then
      LOCAL_VALID=1
    fi
  fi
fi

if [ "$LOCAL_VALID" -eq 1 ]; then
  echo "[$(date '+%F %T')] Local-first NodeQuality report" >> "$LOG_FILE"
  jq -n --arg id "$SERVER_ID" --arg secret "$SECRET" \
    --rawfile report_text "$LOCAL_REPORT" --arg report_url "$REPORT_URL" \
    --argjson tested_at "$TESTED_AT" \
    '{id:$id,secret:$secret,report_text:$report_text,report_url:$report_url,tested_at:$tested_at}' > "$PAYLOAD_FILE"
elif [ -n "$REPORT_URL" ]; then
  echo "[$(date '+%F %T')] WARN: full local report unavailable; using external backup" >> "$LOG_FILE"
  jq -n --arg id "$SERVER_ID" --arg secret "$SECRET" \
    --arg report_url "$REPORT_URL" --argjson tested_at "$TESTED_AT" \
    '{id:$id,secret:$secret,report_url:$report_url,tested_at:$tested_at}' > "$PAYLOAD_FILE"
else
  echo "[$(date '+%F %T')] ERROR: no valid local or external NodeQuality report (exit=$TEST_RC)" >> "$LOG_FILE"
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
  echo "[$(date '+%F %T')] ERROR: failed to upload NodeQuality report to $REPORT_ENDPOINT" >> "$LOG_FILE"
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
  echo "[OK] Existing NodeQuality runner updated; schedule and CF agent unchanged."
  exit 0
fi

# 清掉旧的 fallback cron 标记，便于重复运行安装器。
if [ -f "$BUSYBOX_CRON" ]; then
  sed -i '/# CFSM_NODEQUALITY$/d;/cfsm-nodequality --scheduled/d' "$BUSYBOX_CRON" 2>/dev/null || true
fi

if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  cat > "$SERVICE" <<EOF
[Unit]
Description=CF Server Monitor NodeQuality test
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$RUNNER
TimeoutStartSec=45min
Nice=10
EOF

  cat > "$TIMER" <<'EOF'
[Unit]
Description=Run NodeQuality on the 1st and 15th at 03:00 Asia/Shanghai

[Timer]
OnCalendar=*-*-01,15 03:00:00 Asia/Shanghai
Persistent=true
AccuracySec=1min

[Install]
WantedBy=timers.target
EOF

  systemctl daemon-reload
  systemctl enable --now cfsm-nodequality.timer
  rm -f "$CRON_FILE"

  echo "[OK] NodeQuality 定时任务已安装（systemd）"
  echo "     时间：每月 1 日、15 日，北京时间 03:00"
  systemctl list-timers cfsm-nodequality.timer --no-pager || true
elif [ -d /etc/cron.d ]; then
  cat > "$CRON_FILE" <<EOF
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
*/10 * * * * root $RUNNER --scheduled
EOF
  chmod 644 "$CRON_FILE"

  echo "[OK] NodeQuality 定时任务已安装（cron.d fallback）"
  echo "     脚本每 10 分钟检查一次，仅在北京时间每月 1 日 03 点真正执行。"
elif [ -d /etc/crontabs ]; then
  touch "$BUSYBOX_CRON"
  printf '%s\n' "*/10 * * * * $RUNNER --scheduled # CFSM_NODEQUALITY" >> "$BUSYBOX_CRON"
  chmod 600 "$BUSYBOX_CRON" 2>/dev/null || true

  echo "[OK] NodeQuality 定时任务已安装（BusyBox cron fallback）"
  echo "     脚本每 10 分钟检查一次，仅在北京时间每月 1 日 03 点真正执行。"
else
  echo "[ERROR] 未检测到 systemd 或 cron，无法创建定时任务。" >&2
  exit 1
fi

echo "[INFO] cf-probe 配置：$PROBE_CONFIG"
echo "[INFO] 执行脚本：$RUNNER"
echo "[INFO] 日志：/var/log/cfsm-nodequality.log"
echo
echo "立即测试一次："
echo "  $RUNNER"
echo
echo "查看日志："
echo "  tail -n 80 /var/log/cfsm-nodequality.log"
