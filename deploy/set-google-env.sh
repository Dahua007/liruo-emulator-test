#!/usr/bin/env bash
# 礼若服务端 Google OAuth 配置脚本
# 作用：写入 GOOGLE_OAUTH_CLIENT_ID，重启 pm2 服务并验证接口；验证失败自动还原 .env 并重启。

set -u

PROJECT_DIR="/www/wwwroot/chanlin/server"
ENV_FILE="${PROJECT_DIR}/.env"
GOOGLE_CLIENT_ID="550294662246-djgiiumiffjoka9mehl9bmmjuqqe1mal.apps.googleusercontent.com"
PM2_APP="chanlin-server"
HOME_URL="https://api.linshan.xyz/api/config/home"
GOOGLE_AUTH_URL="https://api.linshan.xyz/api/app-auth/google"

TIMESTAMP="$(date +%Y%m%d%H%M%S)"
BACKUP_FILE="${ENV_FILE}.bak.${TIMESTAMP}"
ENV_EXISTED=0

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"
}

rollback() {
  log "验证失败，开始还原 .env ..."
  if [ "${ENV_EXISTED}" -eq 1 ] && [ -f "${BACKUP_FILE}" ]; then
    cp -a "${BACKUP_FILE}" "${ENV_FILE}"
    log "已还原备份文件：${BACKUP_FILE}"
  else
    rm -f "${ENV_FILE}"
    log "原 .env 不存在，已删除本次新建的 .env"
  fi
  log "正在重启 pm2 服务：${PM2_APP}"
  pm2 restart "${PM2_APP}" --update-env
  log "还原完成，请检查服务端配置后重试。"
}

fail_and_rollback() {
  log "错误：$1"
  rollback
  exit 1
}

# 1. 检查项目目录
if [ ! -d "${PROJECT_DIR}" ]; then
  log "错误：项目目录不存在：${PROJECT_DIR}"
  exit 1
fi
cd "${PROJECT_DIR}" || { log "错误：无法进入项目目录：${PROJECT_DIR}"; exit 1; }
log "项目目录：${PROJECT_DIR}"

# 2. 备份 .env（带时间戳）；不存在则稍后创建
if [ -f "${ENV_FILE}" ]; then
  ENV_EXISTED=1
  cp -a "${ENV_FILE}" "${BACKUP_FILE}" || { log "错误：备份 .env 失败"; exit 1; }
  log "已备份 .env 到：${BACKUP_FILE}"
else
  ENV_EXISTED=0
  touch "${ENV_FILE}" || { log "错误：创建 .env 失败"; exit 1; }
  log ".env 不存在，已新建：${ENV_FILE}"
fi

# 3. 写入/更新 GOOGLE_OAUTH_CLIENT_ID（已有则替换该行，没有则追加）
if grep -q '^GOOGLE_OAUTH_CLIENT_ID=' "${ENV_FILE}"; then
  sed -i "s|^GOOGLE_OAUTH_CLIENT_ID=.*|GOOGLE_OAUTH_CLIENT_ID=${GOOGLE_CLIENT_ID}|" "${ENV_FILE}" \
    || fail_and_rollback "更新 GOOGLE_OAUTH_CLIENT_ID 失败"
  log "已更新 GOOGLE_OAUTH_CLIENT_ID"
else
  # 确保文件以换行结尾，避免追加内容与上一行粘连
  if [ -s "${ENV_FILE}" ] && [ -n "$(tail -c 1 "${ENV_FILE}")" ]; then
    echo "" >> "${ENV_FILE}"
  fi
  echo "GOOGLE_OAUTH_CLIENT_ID=${GOOGLE_CLIENT_ID}" >> "${ENV_FILE}" \
    || fail_and_rollback "追加 GOOGLE_OAUTH_CLIENT_ID 失败"
  log "已追加 GOOGLE_OAUTH_CLIENT_ID"
fi

# 4. 重启 pm2 服务并更新环境变量
log "正在重启 pm2 服务：${PM2_APP}"
if ! pm2 restart "${PM2_APP}" --update-env; then
  fail_and_rollback "pm2 重启失败"
fi
log "pm2 服务重启完成"

# 5. 轮询首页配置接口，最多 60 秒，每 3 秒一次，直到返回 200
log "开始轮询接口：${HOME_URL}（最多 60 秒，每 3 秒一次）"
HOME_OK=0
ELAPSED=0
while [ "${ELAPSED}" -lt 60 ]; do
  HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "${HOME_URL}" || echo "000")"
  log "第 $((ELAPSED + 3)) 秒内检查：HTTP ${HTTP_CODE}"
  if [ "${HTTP_CODE}" = "200" ]; then
    HOME_OK=1
    break
  fi
  sleep 3
  ELAPSED=$((ELAPSED + 3))
done

if [ "${HOME_OK}" -ne 1 ]; then
  fail_and_rollback "60 秒内 ${HOME_URL} 未返回 200"
fi
log "首页配置接口正常（HTTP 200）"

# 6. 验证 Google 登录接口：空 JSON body 时，响应 code 不应为 50301（应为参数错误类）
log "正在验证 Google 登录接口：POST ${GOOGLE_AUTH_URL}（空 JSON body）"
RESPONSE="$(curl -s --max-time 10 -X POST -H 'Content-Type: application/json' -d '{}' "${GOOGLE_AUTH_URL}" || echo "")"
log "接口响应：${RESPONSE}"

if [ -z "${RESPONSE}" ]; then
  fail_and_rollback "Google 登录接口无响应"
fi

# 提取响应中的 code 字段（兼容带空格的 JSON）
RESP_CODE="$(echo "${RESPONSE}" | sed -n 's/.*"code"[[:space:]]*:[[:space:]]*\(-\?[0-9][0-9]*\).*/\1/p' | head -n 1)"

if [ -z "${RESP_CODE}" ]; then
  fail_and_rollback "无法从响应中解析 code 字段"
fi

log "响应 code：${RESP_CODE}"
if [ "${RESP_CODE}" = "50301" ]; then
  fail_and_rollback "响应 code 为 50301，说明 Google 配置未生效"
fi

log "验证通过：响应 code 为 ${RESP_CODE}（参数错误类），不是 50301，Google 配置已生效。"
if [ "${ENV_EXISTED}" -eq 1 ]; then
  log "全部完成。备份文件保留在：${BACKUP_FILE}"
else
  log "全部完成（原 .env 不存在，无备份文件）。"
fi
exit 0
