#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || (cd "$SCRIPT_DIR/../../../.." && pwd))"
JOONY_FILE="${JOONY_FILE:-${REPO_ROOT}/.joony}"
SERVICE="${SERVICE:-dingtalk-agent}"

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

[ -f "$JOONY_FILE" ] || die "Missing ECS config file: $JOONY_FILE"

read_joony_field() {
  local key="$1"
  awk -F'：|:' -v k="$key" '
    {
      gsub(/\r/, "", $0)
      label = $1
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", label)
      if (label == k) {
        val = substr($0, index($0, $2))
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
        print val
        exit
      }
    }
  ' "$JOONY_FILE"
}

ECS_HOST="$(read_joony_field '阿里云实例公网IP')"
ECS_USER="$(read_joony_field '阿里云实例账户')"
ECS_PORT="$(read_joony_field '阿里云实例端口')"
RAW_APP_DIR="$(read_joony_field '项目部署地址')"

ECS_USER="${ECS_USER:-root}"
ECS_PORT="${ECS_PORT:-22}"
APP_DIR="${RAW_APP_DIR%/}"
APP_DIR="${APP_DIR:-/mnt/anthys}"

[ -n "$ECS_HOST" ] || die "Could not parse 阿里云实例公网IP from $JOONY_FILE"

SSH_OPTS=(
  -o BatchMode=yes
  -o StrictHostKeyChecking=accept-new
  -o ConnectTimeout=8
  -p "$ECS_PORT"
)

run_ssh_script() {
  ssh "${SSH_OPTS[@]}" "${ECS_USER}@${ECS_HOST}" "bash -s -- $(printf '%q ' "$@")"
}

usage() {
  cat <<'EOF'
Usage: ecs.sh <command> [args]

Commands:
  status                         Check systemd service, processes, deployed git revision, and /health + /readyz
  logs [N | journalctl-args...]  Tail journalctl logs (default: 120 lines; e.g. logs 200 or logs --since "30 min ago")
  inspect-group [conversationId] Inspect PostgreSQL bystander_policies, group directory, and recent traces
  diagnose [conversationId]      Run status + non-secret env flags + DB group state + filtered activation/bystander logs
  deploy [--skip-db-push]        Check ECS GitHub remote reachability, run deploy/deploy.sh, and verify health
  exec <command...>              Execute a command on the ECS host over SSH
EOF
}

cmd_status() {
  run_ssh_script "$APP_DIR" "$SERVICE" <<'EOF'
set -euo pipefail
APP_DIR="$1"
SERVICE="$2"
APP_PATH="$(systemctl show "$SERVICE" -p WorkingDirectory --value 2>/dev/null || true)"
if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  if [ -d "${APP_DIR}/app" ]; then APP_PATH="${APP_DIR}/app"; else APP_PATH="$APP_DIR"; fi
fi
echo "=== SYSTEMD ($SERVICE) ==="
systemctl is-active "$SERVICE" || true
systemctl --no-pager --full status "$SERVICE" | head -n 12 || true
echo "=== PROCESSES (node / dws) ==="
ps aux | grep -E "node|dws" | grep -v grep || true
echo "=== GIT REVISION ($APP_PATH) ==="
APP_USER="$(systemctl show "$SERVICE" -p User --value 2>/dev/null || echo anthys)"
runuser -u "$APP_USER" -- git -C "$APP_PATH" log -3 --oneline || true
runuser -u "$APP_USER" -- git -C "$APP_PATH" status --short || true
echo "=== HEALTH / READYZ ==="
ADMIN_PORT="$(grep -E '^ADMIN_PORT=' "$APP_PATH/.env" 2>/dev/null | head -n1 | cut -d= -f2 || echo 8787)"
ADMIN_PORT="${ADMIN_PORT:-8787}"
curl -sS "http://127.0.0.1:${ADMIN_PORT}/health" || true
echo ""
curl -sS "http://127.0.0.1:${ADMIN_PORT}/readyz" || true
echo ""
EOF
}

cmd_logs() {
  if [ $# -eq 0 ]; then
    ssh "${SSH_OPTS[@]}" "${ECS_USER}@${ECS_HOST}" "journalctl -u $(printf '%q' "$SERVICE") -n 120 --no-pager"
    return
  fi
  if [[ "$1" =~ ^[0-9]+$ ]] && [ $# -eq 1 ]; then
    ssh "${SSH_OPTS[@]}" "${ECS_USER}@${ECS_HOST}" "journalctl -u $(printf '%q' "$SERVICE") -n $(printf '%q' "$1") --no-pager"
    return
  fi
  ssh "${SSH_OPTS[@]}" "${ECS_USER}@${ECS_HOST}" "journalctl -u $(printf '%q' "$SERVICE") --no-pager $(printf '%q ' "$@")"
}

cmd_inspect_group() {
  local cid="${1:-}"
  if [ -n "$cid" ] && [[ "$cid" =~ [^A-Za-z0-9_+/=-] ]]; then
    die "Invalid conversationId format: $cid"
  fi
  run_ssh_script "$cid" <<'EOF'
set -euo pipefail
CID="${1:-}"
echo "=== defaultBystanderPolicy (sys_configs) ==="
su - postgres -c "psql -d dingtalk_agent -c \"SELECT key, value FROM sys_configs WHERE key = 'defaultBystanderPolicy';\""

if [ -n "$CID" ]; then
  echo "=== bystander_policies ($CID) ==="
  su - postgres -c "psql -d dingtalk_agent -x -c \"SELECT *, CASE WHEN qa_mode_expires_at > 0 THEN (to_timestamp(qa_mode_expires_at / 1000.0) AT TIME ZONE 'Asia/Shanghai')::text ELSE NULL END AS qa_expires_cst FROM bystander_policies WHERE conversation_id = '${CID}';\""
  echo "=== group_directory ($CID) ==="
  su - postgres -c "psql -d dingtalk_agent -c \"SELECT conversation_id, name FROM dingtalk_group_directory WHERE conversation_id = '${CID}';\""
  echo "=== recent react_traces ($CID) ==="
  su - postgres -c "psql -d dingtalk_agent -c \"SELECT created_at AT TIME ZONE 'Asia/Shanghai' AS created_cst, sender_nick, proactive, left(question, 60) AS question, left(answer, 60) AS answer FROM react_traces WHERE conversation_id = '${CID}' ORDER BY created_at DESC LIMIT 10;\""
else
  echo "=== all bystander_policies ==="
  su - postgres -c "psql -d dingtalk_agent -c \"SELECT conversation_id, bystander_enabled, proactive_reply_enabled, qa_mode_enabled, CASE WHEN qa_mode_expires_at > 0 THEN (to_timestamp(qa_mode_expires_at / 1000.0) AT TIME ZONE 'Asia/Shanghai')::text ELSE NULL END AS qa_expires_cst, activation_enabled, activation_shadow_mode, activation_ttl_seconds, activation_confidence FROM bystander_policies ORDER BY updated_at DESC;\""
fi
EOF
}

cmd_diagnose() {
  local cid="${1:-}"
  cmd_status
  echo "=== SAFE ENV FLAGS ==="
  run_ssh_script "$APP_DIR" "$SERVICE" "$cid" <<'EOF'
set -euo pipefail
APP_DIR="$1"
SERVICE="$2"
CID="${3:-}"
APP_PATH="$(systemctl show "$SERVICE" -p WorkingDirectory --value 2>/dev/null || true)"
if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  if [ -d "${APP_DIR}/app" ]; then APP_PATH="${APP_DIR}/app"; else APP_PATH="$APP_DIR"; fi
fi
grep -E "^(NODE_ENV|LOG_LEVEL|BYSTANDER_|GROUP_ACTIVATION_|SILENT_INVESTIGATION_|DWS_CLI_ENABLED|DWS_BINARY|CLUSTER_ENABLED|ADMIN_PORT)=" "$APP_PATH/.env" || true
echo "=== FILTERED LOGS (last 200 matching lines) ==="
if [ -n "$CID" ]; then
  journalctl -u "$SERVICE" -n 400 --no-pager | grep -F "$CID" | tail -n 80 || true
else
  journalctl -u "$SERVICE" -n 400 --no-pager | grep -iE "activation|bystander|dws group|judge|shadow|warn|error" | tail -n 80 || true
fi
EOF
  cmd_inspect_group "$cid"
}

cmd_deploy() {
  local skip_db="0"
  while [ $# -gt 0 ]; do
    case "$1" in
      --skip-db-push)
        skip_db="1"
        shift
        ;;
      *)
        die "Unknown deploy option: $1"
        ;;
    esac
  done

  run_ssh_script "$APP_DIR" "$SERVICE" "$skip_db" <<'EOF'
set -euo pipefail
APP_DIR="$1"
SERVICE="$2"
SKIP_DB_PUSH="$3"
APP_PATH="$(systemctl show "$SERVICE" -p WorkingDirectory --value 2>/dev/null || true)"
if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  if [ -d "${APP_DIR}/app" ]; then APP_PATH="${APP_DIR}/app"; else APP_PATH="$APP_DIR"; fi
fi
DEPLOY_DIR="$(dirname "$APP_PATH")"
APP_USER="$(systemctl show "$SERVICE" -p User --value 2>/dev/null || echo anthys)"

echo "Checking GitHub connectivity as ${APP_USER} in ${APP_PATH}..."
if ! runuser -u "$APP_USER" -- git -C "$APP_PATH" ls-remote origin HEAD >/dev/null 2>&1; then
  echo "GitHub connectivity check failed for user ${APP_USER}." >&2
  echo "Hints: check 'runuser -u ${APP_USER} -- ssh -T git@github.com', systemd HOME vs ~/.ssh, or git remote URL." >&2
  exit 2
fi

APP_USER="$APP_USER" \
APP_DIR="$DEPLOY_DIR" \
SERVICE="$SERVICE" \
SKIP_DB_PUSH="$SKIP_DB_PUSH" \
bash "$APP_PATH/deploy/deploy.sh"
EOF
  cmd_status
}

cmd_exec() {
  [ $# -gt 0 ] || die "exec requires a command"
  ssh "${SSH_OPTS[@]}" "${ECS_USER}@${ECS_HOST}" "$(printf '%q ' "$@")"
}

cmd="${1:-help}"
shift || true

case "$cmd" in
  status)
    cmd_status
    ;;
  logs)
    cmd_logs "$@"
    ;;
  inspect-group)
    cmd_inspect_group "$@"
    ;;
  diagnose)
    cmd_diagnose "$@"
    ;;
  deploy)
    cmd_deploy "$@"
    ;;
  exec)
    cmd_exec "$@"
    ;;
  help|-h|--help)
    usage
    ;;
  *)
    usage >&2
    exit 1
    ;;
esac
