#!/usr/bin/env bash
# 礼若服务端：更新 GOOGLE_OAUTH_CLIENT_ID 为正确的 Web 客户端 ID
# 用法：curl -fsSL https://cdn.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main/deploy/set-google-env2.sh | bash

set -u
set -o pipefail

PROJECT_DIR="/www/wwwroot/chanlin/server"
ENV_FILE="${PROJECT_DIR}/.env"
CLIENT_ID="550294662246-7eupltre0p3q6eg34gqvu0tfrjk51lk3.apps.googleusercontent.com"
HEALTH_URL="https://api.linshan.xyz/api/config/home"
VERIFY_URL="https://api.linshan.xyz/api/app-auth/google"
TIMESTAMP="$(date +%Y%m%d%H%M%S)"
BACKUP_FILE="${ENV_FILE}.bak.${TIMESTAMP}"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"
}

# 失败时还原 .env 并重启服务，然后以非零状态退出
rollback() {
  log "❌ $1"
  log "正在还原 .env 备份：${BACKUP_FILE}"
  if cp -a "${BACKUP_FILE}" "${ENV_FILE}"; then
    log "✅ .env 已还原"
  else
    log "❌ .env 还原失败，请手动从备份恢复：${BACKUP_FILE}"
  fi
  log "正在重启服务 chanlin-server（还原后）..."
  if (cd "${PROJECT_DIR}" && pm2 restart chanlin-server --update-env); then
    log "✅ 服务已按还原后的 .env 重启"
  else
    log "❌ 还原后重启服务失败，请手动检查 pm2 状态"
  fi
  exit 1
}

log "===== 开始更新 GOOGLE_OAUTH_CLIENT_ID ====="
log "项目目录：${PROJECT_DIR}"
log "目标 Web 客户端 ID：${CLIENT_ID}"

if [ ! -d "${PROJECT_DIR}" ]; then
  log "❌ 项目目录不存在：${PROJECT_DIR}，中止（未做任何修改）"
  exit 1
fi

if [ ! -f "${ENV_FILE}" ]; then
  log "❌ .env 文件不存在：${ENV_FILE}，中止（未做任何修改）"
  exit 1
fi

# 1. 备份 .env（带时间戳）
log "正在备份 .env 到：${BACKUP_FILE}"
if ! cp -a "${ENV_FILE}" "${BACKUP_FILE}"; then
  log "❌ 备份 .env 失败，中止（未做任何修改）"
  exit 1
fi
log "✅ 备份完成"

# 2. 写入 / 更新 GOOGLE_OAUTH_CLIENT_ID
if grep -q '^GOOGLE_OAUTH_CLIENT_ID=' "${ENV_FILE}"; then
  log "检测到已有 GOOGLE_OAUTH_CLIENT_ID，正在更新其值..."
  if ! sed -i "s|^GOOGLE_OAUTH_CLIENT_ID=.*|GOOGLE_OAUTH_CLIENT_ID=${CLIENT_ID}|" "${ENV_FILE}"; then
    rollback "更新 GOOGLE_OAUTH_CLIENT_ID 失败"
  fi
else
  log "未检测到 GOOGLE_OAUTH_CLIENT_ID，正在追加写入..."
  # 若文件末尾没有换行，先补一个，避免与上一行粘连
  if [ -s "${ENV_FILE}" ] && [ -n "$(tail -c 1 "${ENV_FILE}")" ]; then
    echo "" >> "${ENV_FILE}" || rollback "写入 .env 失败"
  fi
  echo "GOOGLE_OAUTH_CLIENT_ID=${CLIENT_ID}" >> "${ENV_FILE}" || rollback "追加 GOOGLE_OAUTH_CLIENT_ID 失败"
fi

# 核对写入结果
if grep -qx "GOOGLE_OAUTH_CLIENT_ID=${CLIENT_ID}" "${ENV_FILE}"; then
  log "✅ .env 中 GOOGLE_OAUTH_CLIENT_ID 已确认写入正确值"
else
  rollback ".env 写入后核对失败，未找到预期的 GOOGLE_OAUTH_CLIENT_ID"
fi

# 3. 重启服务并更新环境变量
log "正在重启服务：pm2 restart chanlin-server --update-env"
if ! (cd "${PROJECT_DIR}" && pm2 restart chanlin-server --update-env); then
  rollback "pm2 重启 chanlin-server 失败"
fi
log "✅ 服务重启命令执行完成"

# 4. 轮询健康检查：最多 60 秒，每 3 秒一次，直到返回 200
log "正在轮询健康检查（最多 60 秒，每 3 秒一次）：${HEALTH_URL}"
HEALTH_OK=0
ELAPSED=0
while [ "${ELAPSED}" -le 60 ]; do
  HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "${HEALTH_URL}" || echo "000")"
  log "健康检查：已等待 ${ELAPSED} 秒，HTTP 状态码 ${HTTP_CODE}"
  if [ "${HTTP_CODE}" = "200" ]; then
    HEALTH_OK=1
    break
  fi
  if [ "${ELAPSED}" -ge 60 ]; then
    break
  fi
  sleep 3
  ELAPSED=$((ELAPSED + 3))
done

if [ "${HEALTH_OK}" -ne 1 ]; then
  rollback "健康检查超时：60 秒内 ${HEALTH_URL} 未返回 200"
fi
log "✅ 健康检查通过（HTTP 200）"

# 5. 验证 Google 登录接口已配置：POST 空 body 应返回 code 40001（缺少 idToken）
log "正在验证 Google 登录接口配置：POST ${VERIFY_URL}（空 body）"
VERIFY_RESPONSE="$(curl -s --max-time 10 -X POST -H 'Content-Type: application/json' -d '{}' "${VERIFY_URL}" || echo "")"
log "接口返回：${VERIFY_RESPONSE}"

if echo "${VERIFY_RESPONSE}" | grep -Eq '"code"[[:space:]]*:[[:space:]]*"?40001"?'; then
  log "✅ 验证通过：接口返回 code 40001（缺少 idToken），说明 GOOGLE_OAUTH_CLIENT_ID 已配置生效"
else
  rollback "验证失败：接口未返回 code 40001，实际返回：${VERIFY_RESPONSE}"
fi

log "===== 🎉 更新完成 ====="
log "GOOGLE_OAUTH_CLIENT_ID 已更新为 Web 客户端 ID：${CLIENT_ID}"
log "备份文件保留在：${BACKUP_FILE}（确认无误后可手动删除）"
exit 0
