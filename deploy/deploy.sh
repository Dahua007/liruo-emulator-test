#!/usr/bin/env bash
# 礼若服务端一键部署（2026-12-29：公开配置接口 + App 登录，文件从 GitHub 拉取）
# 用法（腾讯云 OrcaTerm，仓库临时设为公开后）：
#   curl -fsSL https://raw.githubusercontent.com/Dahua007/liruo-emulator-test/main/deploy/deploy.sh | bash
# 全部为新增功能，不改小程序现有接口；任一步失败自动回滚。
set -u

PROJECT_DIR="${PROJECT_DIR:-/www/wwwroot/chanlin/server}"
RAW_BASE="${RAW_BASE:-https://raw.githubusercontent.com/Dahua007/liruo-emulator-test/main/deploy}"
API_BASE="${API_BASE:-https://api.linshan.xyz/api}"
PM2_BIN="${PM2_BIN:-pm2}"
PM2_APP="${PM2_APP:-chanlin-server}"
TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$PROJECT_DIR/backup-20261229-$TS"
# 本次部署的 9 个文件（相对项目目录）
ALL_FILES="app.js package.json package-lock.json config/db.js routes/config.js routes/appAuth.js services/appAuthSchema.js services/googleAuth.js services/sms.js"
# 将被覆盖的旧文件（备份+回滚用）
OLD_FILES="app.js package.json package-lock.json config/db.js routes/config.js"
# 本次新增文件（回滚时删除）
NEW_FILES="routes/appAuth.js services/appAuthSchema.js services/googleAuth.js services/sms.js"

log() { echo "[部署] $*"; }
fail() { echo "[部署][失败] $*" >&2; }

rollback() {
  log "开始自动回滚（备份目录：$BACKUP_DIR）..."
  for f in $OLD_FILES; do
    if [ -f "$BACKUP_DIR/$f" ]; then
      mkdir -p "$PROJECT_DIR/$(dirname "$f")"
      cp -f "$BACKUP_DIR/$f" "$PROJECT_DIR/$f" && log "已还原 $f"
    fi
  done
  for f in $NEW_FILES; do
    rm -f "$PROJECT_DIR/$f" && log "已删除新增文件 $f"
  done
  # 数据库不回滚：新增字段/表旧代码不读，留着无害；覆盖 chanlin.db 会丢新数据
  log "重启服务 $PM2_APP ..."
  "$PM2_BIN" restart "$PM2_APP" || fail "回滚重启失败，请手动执行：pm2 restart $PM2_APP"
  log "回滚完成。线上小程序应已恢复部署前状态，请打开小程序确认。"
}

die() {
  fail "$1"
  rollback
  exit 1
}

log "==== 礼若服务端一键部署开始 ===="
log "项目目录：$PROJECT_DIR"
log "文件来源：$RAW_BASE"

# 0. 前置检查
[ -d "$PROJECT_DIR" ] || { fail "项目目录不存在：$PROJECT_DIR"; exit 1; }
[ -f "$PROJECT_DIR/app.js" ] || { fail "$PROJECT_DIR 下没有 app.js，目录可能不对"; exit 1; }
command -v curl >/dev/null 2>&1 || { fail "服务器没有 curl"; exit 1; }
command -v "$PM2_BIN" >/dev/null 2>&1 || { fail "找不到 pm2 命令"; exit 1; }
cd "$PROJECT_DIR" || { fail "无法进入项目目录"; exit 1; }

# 1. 备份
log "第1步：备份数据库和将被覆盖的旧文件到 $BACKUP_DIR"
mkdir -p "$BACKUP_DIR" || { fail "创建备份目录失败"; exit 1; }
if [ -f chanlin.db ]; then
  cp -f chanlin.db "$BACKUP_DIR/chanlin.db" || { fail "备份 chanlin.db 失败"; exit 1; }
  log "已备份 chanlin.db"
else
  log "警告：当前目录没有 chanlin.db（数据库可能在别处），跳过数据库备份"
fi
for f in $OLD_FILES; do
  if [ -f "$f" ]; then
    mkdir -p "$BACKUP_DIR/$(dirname "$f")"
    cp -f "$f" "$BACKUP_DIR/$f" || { fail "备份 $f 失败"; exit 1; }
    log "已备份 $f"
  else
    log "警告：旧文件 $f 不存在，跳过"
  fi
done
log "备份完成：$(ls "$BACKUP_DIR" | tr '\n' ' ')"

# 2. 从 GitHub 逐个下载 9 个文件到临时目录（先全部下完再覆盖，避免下到一半）
log "第2步：从 GitHub 下载 9 个部署文件"
TMP_DIR="$(mktemp -d /tmp/server-app-deploy-XXXXXX)" || die "创建临时目录失败"
for f in $ALL_FILES; do
  mkdir -p "$TMP_DIR/$(dirname "$f")"
  curl -fsSL "$RAW_BASE/$f" -o "$TMP_DIR/$f" || die "下载 $f 失败（仓库是否已临时设为公开？网络是否通 GitHub？）"
  [ -s "$TMP_DIR/$f" ] || die "下载的 $f 是空文件"
  log "已下载 $f（$(stat -c%s "$TMP_DIR/$f" 2>/dev/null || echo '?') 字节）"
done
log "9 个文件下载完成"

# 3. 覆盖到项目目录（不碰 chanlin.db/.env/uploads）
log "第3步：覆盖 9 个文件"
for f in $ALL_FILES; do
  mkdir -p "$PROJECT_DIR/$(dirname "$f")"
  cp -f "$TMP_DIR/$f" "$PROJECT_DIR/$f" || die "覆盖 $f 失败"
done
rm -rf "$TMP_DIR"
for f in $NEW_FILES; do
  [ -f "$f" ] || die "新文件 $f 不在，覆盖可能不完整"
done
log "文件覆盖完成"

# 4. 装新依赖
log "第4步：安装新依赖（bcryptjs）"
npm install --production || die "npm install 失败"
log "依赖安装完成"

# 5. 重启
log "第5步：重启服务 $PM2_APP"
"$PM2_BIN" restart "$PM2_APP" || die "pm2 restart 失败"
log "等待服务起来（5秒）..."
sleep 5

# 6. 冒烟验证 5 条，任一失败自动回滚
log "第6步：冒烟验证（5条）"
check_status() {
  local desc="$1" want="$2"; shift 2
  local got
  got="$(curl -s -o /tmp/deploy-check-body.txt -w '%{http_code}' --max-time 15 "$@" || echo 000)"
  if [ "$got" = "$want" ]; then
    log "通过：$desc（HTTP $got）"
  else
    fail "不通过：$desc（期望 HTTP $want，实际 HTTP $got）"
    head -c 300 /tmp/deploy-check-body.txt 2>/dev/null; echo
    return 1
  fi
}
check_body_code() {
  local desc="$1" want="$2"; shift 2
  local body
  body="$(curl -s --max-time 15 "$@" || echo '')"
  if echo "$body" | grep -q "\"code\"[[:space:]]*:[[:space:]]*$want"; then
    log "通过：$desc（code $want）"
  else
    fail "不通过：$desc（期望 code $want，实际响应：$(echo "$body" | head -c 200)）"
    return 1
  fi
}

OK=1
check_status "新配置接口 /config/app" 200 "$API_BASE/config/app" || OK=0
check_status "小程序原接口 /config/home" 200 "$API_BASE/config/home" || OK=0
check_status "禅林原接口匿名 /chanlin/buddhas" 401 "$API_BASE/chanlin/buddhas" || OK=0
check_body_code "Google登录未配置 /app-auth/google" 50301 -X POST -H 'Content-Type: application/json' -d '{"idToken":"fake"}' "$API_BASE/app-auth/google" || OK=0
check_body_code "发验证码短信未配置 /app-auth/phone/send-code" 50302 -X POST -H 'Content-Type: application/json' -d '{"phone":"13800138000","type":"register"}' "$API_BASE/app-auth/phone/send-code" || OK=0

if [ "$OK" != "1" ]; then
  die "冒烟验证未全部通过"
fi

log "==== 部署成功 ===="
log "5条验证全部通过。备份在 $BACKUP_DIR（确认无误前请勿删除）。"
log "请再打开小程序点几页（首页/禅林/我的）确认正常；装 App 112 版可看禅林后台配置。"
log "记得把 GitHub 仓库改回私有。"
log "短信和 Google 登录配置好环境变量后，执行 pm2 restart $PM2_APP 即生效。"
exit 0
