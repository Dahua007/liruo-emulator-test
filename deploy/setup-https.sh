#!/usr/bin/env bash
#
# setup-https.sh —— 为礼若 App 服务启用 HTTPS（Let's Encrypt）
#
# 前置条件（已就绪）：
#   - 服务器：东京 47.79.90.64，nginx 反代 80 -> 3000
#   - 域名：app.linshan.xyz 的 DNS 已指向本机
#
# 本脚本做四件事：
#   1. apt 安装 certbot + python3-certbot-nginx
#   2. certbot --nginx 申请证书并自动改 nginx 配置（HTTP 跳转 HTTPS）
#   3. curl 验证 https://app.linshan.xyz/api/config/home 返回 200（失败重试）
#   4. certbot renew --dry-run 验证自动续期可用
#
# 用法：sudo bash setup-https.sh   （或以 root 运行）
# 任一步骤失败都会打印中文报错并以非零状态退出。

set -Eeuo pipefail

DOMAIN="app.linshan.xyz"
EMAIL="liuhua978@gmail.com"
VERIFY_URL="https://${DOMAIN}/api/config/home"
MAX_RETRIES=5
RETRY_INTERVAL=3

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"
}

fail() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] 错误：$*" >&2
    exit 1
}

# 未被显式处理的命令失败时，报出出错行号和退出码
trap 'echo "[$(date "+%Y-%m-%d %H:%M:%S")] 错误：第 ${LINENO} 行命令执行失败（退出码 $?），脚本中止。" >&2' ERR

# ---------- 权限检查：apt / certbot 改 nginx 都需要 root ----------
if [ "$(id -u)" -eq 0 ]; then
    SUDO=""
elif command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
    log "当前不是 root，将通过 sudo 执行需要权限的命令。"
else
    fail "需要 root 权限且未找到 sudo，请以 root 运行：sudo bash setup-https.sh"
fi

log "开始为 ${DOMAIN} 配置 HTTPS（Let's Encrypt）……"

# ---------- 前置检查：nginx 配置本身无误 ----------
if command -v nginx >/dev/null 2>&1; then
    log "检查 nginx 配置（nginx -t）……"
    $SUDO nginx -t || fail "nginx 配置检查未通过，请先修复 nginx 配置再重试。"
else
    fail "未找到 nginx，请先确认 nginx 已安装且反代 80 -> 3000 已生效。"
fi

# DNS 解析提示（只警告不中止，解析不对时 certbot 会给出明确报错）
RESOLVED_IP="$(getent hosts "${DOMAIN}" 2>/dev/null | awk '{print $1}' | head -n 1 || true)"
if [ -n "${RESOLVED_IP}" ]; then
    log "DNS 检查：${DOMAIN} 当前解析到 ${RESOLVED_IP}（预期 47.79.90.64）。"
    if [ "${RESOLVED_IP}" != "47.79.90.64" ]; then
        log "警告：解析结果与预期不一致，若 DNS 刚修改请等传播完成后再运行；继续尝试……"
    fi
else
    log "警告：本机暂时解析不到 ${DOMAIN}，继续尝试，certbot 失败时会报错。"
fi

# ---------- 1. 安装 certbot ----------
log "步骤 1/4：更新 apt 索引……"
$SUDO apt-get update || fail "apt-get update 失败，请检查网络/软件源。"

log "步骤 1/4：安装 certbot、python3-certbot-nginx（及验证用的 curl）……"
$SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y certbot python3-certbot-nginx curl \
    || fail "certbot 安装失败，请查看上方 apt 输出。"

command -v certbot >/dev/null 2>&1 || fail "certbot 安装后仍找不到命令，请检查 PATH。"
log "certbot 版本：$(certbot --version 2>&1)"

# ---------- 2. 申请证书并自动配置 nginx ----------
log "步骤 2/4：向 Let's Encrypt 申请 ${DOMAIN} 证书并自动配置 nginx（--redirect：80 跳转 443）……"
$SUDO certbot --nginx \
    -d "${DOMAIN}" \
    --non-interactive \
    --agree-tos \
    -m "${EMAIL}" \
    --redirect \
    || fail "certbot 申请/安装证书失败。常见原因：DNS 未指向本机、80 端口未放行、nginx 配置里没有 ${DOMAIN} 的 server_name。请看上方 certbot 输出。"

log "证书申请完成，nginx 已切换为 HTTPS。"

# ---------- 3. 验证 HTTPS 接口返回 200 ----------
log "步骤 3/4：验证 ${VERIFY_URL} 是否返回 200（最多重试 ${MAX_RETRIES} 次）……"
HTTP_CODE=""
for attempt in $(seq 1 "${MAX_RETRIES}"); do
    HTTP_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "${VERIFY_URL}" 2>/dev/null || echo "000")"
    if [ "${HTTP_CODE}" = "200" ]; then
        log "验证通过：第 ${attempt} 次请求 ${VERIFY_URL} 返回 200。"
        break
    fi
    log "第 ${attempt}/${MAX_RETRIES} 次请求返回 ${HTTP_CODE}（预期 200）。"
    if [ "${attempt}" -lt "${MAX_RETRIES}" ]; then
        sleep "${RETRY_INTERVAL}"
    fi
done

if [ "${HTTP_CODE}" != "200" ]; then
    fail "HTTPS 验证失败：${VERIFY_URL} 最后返回 ${HTTP_CODE}。证书可能已装好，请检查 nginx 反代与 3000 端口的 App 服务是否正常（curl -v ${VERIFY_URL}）。"
fi

# ---------- 4. 验证自动续期 ----------
log "步骤 4/4：测试证书自动续期（certbot renew --dry-run）……"
$SUDO certbot renew --dry-run \
    || fail "certbot renew --dry-run 失败，自动续期不可用，请看上方输出排查（证书本身已生效，但到期前必须解决续期）。"

# 顺带确认续期定时器状态（不作为成败条件）
if command -v systemctl >/dev/null 2>&1; then
    if systemctl is-enabled certbot.timer >/dev/null 2>&1; then
        log "自动续期定时器 certbot.timer 已启用："
        systemctl list-timers certbot.timer --no-pager 2>/dev/null | head -n 3 || true
    else
        log "警告：未检测到已启用的 certbot.timer，请手动确认续期机制（systemctl status certbot.timer），或检查是否有 certbot 的 cron 任务。"
    fi
fi

log "全部完成：https://${DOMAIN} 已启用 HTTPS，接口验证 200，自动续期测试通过。"
