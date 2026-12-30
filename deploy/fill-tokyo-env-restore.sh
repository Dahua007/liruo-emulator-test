#!/bin/bash
# 【东京服务器】填写老照片修复所需 .env 变量（交互式粘贴，不回显密钥）
#
# 背景：东京部署时生成的 .env 里 COS/AI 密钥留空、且缺 HOST，导致
#   上传返回 "undefined/uploads/..." -> /restore/submit 回「图片地址无效」；
#   即使修好 HOST，AI 密钥为空时 submit 回 503「修复服务暂未开通」。
#
# 用法（在【东京服务器】上执行，先在【国内服务器】.env 里看好同名变量的值再逐个粘贴）：
#   bash fill-tokyo-env-restore.sh
# 每个变量：直接回车 = 保持现有值不变；粘贴新值后回车 = 更新。
# 密钥只在本机终端输入，不要发到聊天里。
#
# 变量来源：
#   从【国内服务器】.env 复制同名值：COS_SECRET_ID COS_SECRET_KEY COS_BUCKET COS_REGION
#     COS_DOMAIN（国内没配可回车用默认 https://img.linshan.xyz）
#     TENCENT_TOKENHUB_API_KEY（照片修复） BAIDU_API_KEY BAIDU_SECRET_KEY（照片上色）
#   东京专用、不要复制国内的：HOST=https://app.linshan.xyz（国内是 api 域名，复制过来修复仍失败）
#   不需要填：TENCENT_WAND_BASE / BAIDU_API_BASE（代码默认即官方地址）、WX_APPID / WX_SECRET
#     （内容安全检测失败时放行，App 用户无 openid；把微信密钥放东京无收益）
#
# 流程：备份 .env -> 逐个填变量 -> 补 nginx 修复长请求超时(180s) -> pm2 restart --update-env
#       -> 健康检查（/ 与 /api/config/home 200、/api/restore/status 未登录 401）
#       -> 失败自动回滚 .env 并重启。脚本不打印任何变量值。
set -u

APP_DIR="${APP_DIR:-/www/wwwroot/chanlin-app/server}"
PM2_BIN="${PM2_BIN:-pm2}"
PM2_APP="${PM2_APP:-chanlin-app}"
HEALTH_BASE="${HEALTH_BASE:-http://127.0.0.1:3000}"
NGINX_SITE="${NGINX_SITE:-/etc/nginx/sites-available/chanlin-app}"
ENV_FILE="$APP_DIR/.env"

# 交互输入走终端（支持 curl | bash）；本地测试可用 FORCE_STDIN=1 从标准输入读
if [ "${FORCE_STDIN:-0}" = "1" ]; then
  exec 3<&0
elif [ -r /dev/tty ]; then
  exec 3</dev/tty
else
  exec 3<&0
fi

fail() { echo "失败：$1" >&2; exit 1; }

[ -d "$APP_DIR" ] || fail "目录不存在：$APP_DIR（确认在【东京服务器】执行）"
[ -f "$ENV_FILE" ] || fail ".env 不存在：$ENV_FILE"
command -v "$PM2_BIN" >/dev/null || fail "找不到 pm2 命令"
command -v curl >/dev/null || fail "找不到 curl 命令"

BACKUP="$ENV_FILE.bak-$(date +%Y%m%d%H%M%S)"
cp -p "$ENV_FILE" "$BACKUP" || fail "备份 .env 失败"
chmod 600 "$BACKUP" "$ENV_FILE" 2>/dev/null || true
echo "已备份 .env -> $BACKUP"

# 当前是否已填（只报有/无，不报值）
has_value() {
  grep -Eq "^$1=.+" "$ENV_FILE" && ! grep -Eq "^$1=('{2}|\"{2})?$" "$ENV_FILE"
}

# 更新或追加一个变量（值单引号包裹，特殊字符安全）
set_var() {
  local key="$1" value="$2" tmp
  tmp=$(mktemp) || fail "mktemp 失败"
  grep -v "^${key}=" "$ENV_FILE" > "$tmp" || true
  printf "%s='%s'\n" "$key" "$(printf '%s' "$value" | sed "s/'/'\\\\''/g")" >> "$tmp"
  cat "$tmp" > "$ENV_FILE" && rm -f "$tmp"
  chmod 600 "$ENV_FILE" 2>/dev/null || true
}

# 提示填一个变量：$1 变量名 $2 说明 $3 是否密钥(1=不回显) $4 默认值(可空，回车且当前为空时写入)
ask_var() {
  local key="$1" desc="$2" secret="$3" def="${4:-}" cur="未填" input=""
  has_value "$key" && cur="已填"
  printf '%s（%s，当前：%s）\n' "$key" "$desc" "$cur"
  if [ -n "$def" ]; then
    printf '  直接回车保持不变；当前为空时回车写入默认值 %s\n' "$def"
  else
    printf '  直接回车保持不变\n'
  fi
  printf '  粘贴值后回车：'
  if [ "$secret" = "1" ]; then
    IFS= read -rs input <&3 || input=""
    printf '\n'
  else
    IFS= read -r input <&3 || input=""
  fi
  # 去掉粘贴时可能带入的首尾空格与引号
  input=$(printf '%s' "$input" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/")
  if [ -n "$input" ]; then
    set_var "$key" "$input"
    echo "  已更新 $key"
  elif [ -n "$def" ] && ! has_value "$key"; then
    set_var "$key" "$def"
    echo "  已写入默认值 $key=$def"
  else
    echo "  保持不变 $key"
  fi
}

echo "===== 逐个填写（值从【国内服务器】.env 同名变量复制，HOST 除外）====="
ask_var HOST "东京专用，不要复制国内的" 0 "https://app.linshan.xyz"
ask_var TENCENT_TOKENHUB_API_KEY "照片修复，必填" 1
ask_var BAIDU_API_KEY "照片上色，必填" 1
ask_var BAIDU_SECRET_KEY "照片上色，必填" 1
ask_var COS_SECRET_ID "修复结果存存储桶，强烈建议" 1
ask_var COS_SECRET_KEY "修复结果存存储桶，强烈建议" 1
ask_var COS_BUCKET "修复结果存存储桶，强烈建议" 0
ask_var COS_REGION "修复结果存存储桶，强烈建议" 0
ask_var COS_DOMAIN "存储桶访问域名" 0 "https://img.linshan.xyz"

echo "===== 填写结果（只报有/无）====="
MISSING=""
for k in HOST TENCENT_TOKENHUB_API_KEY BAIDU_API_KEY BAIDU_SECRET_KEY COS_SECRET_ID COS_SECRET_KEY COS_BUCKET COS_REGION COS_DOMAIN; do
  if has_value "$k"; then echo "  $k 已填"; else echo "  $k 未填"; MISSING="$MISSING $k"; fi
done
if [ -n "$MISSING" ]; then
  echo "警告：以下变量仍为空：$MISSING"
  echo "  HOST / AI 密钥为空时修复仍不可用；COS 为空时结果图改存东京本地 uploads（能用，保存较慢）。"
  printf '仍要重启服务吗？(y/N)：'
  IFS= read -r ans <&3 || ans=""
  case "$ans" in y|Y) ;; *) echo "已取消重启，.env 已保存，备份在 $BACKUP"; exit 0 ;; esac
fi

# nginx：修复是服务端同步等 AI 的长请求（最长约 60s+），默认 proxy_read_timeout 60s 会 504
if [ -f "$NGINX_SITE" ] && ! grep -q "proxy_read_timeout" "$NGINX_SITE"; then
  NGINX_BAK="$NGINX_SITE.bak-$(date +%Y%m%d%H%M%S)"
  cp -p "$NGINX_SITE" "$NGINX_BAK" 2>/dev/null || NGINX_BAK=""
  if sed -i '/proxy_pass/a\        proxy_connect_timeout 10s;\n        proxy_send_timeout 180s;\n        proxy_read_timeout 180s;' "$NGINX_SITE" \
     && nginx -t >/dev/null 2>&1; then
    systemctl reload nginx >/dev/null 2>&1 || nginx -s reload >/dev/null 2>&1 || true
    echo "已补 nginx 代理超时 180s（备份 $NGINX_BAK）"
  else
    [ -n "$NGINX_BAK" ] && cp -p "$NGINX_BAK" "$NGINX_SITE"
    echo "警告：nginx 超时补丁失败已回滚，修复长请求可能 504，请手动给 $NGINX_SITE 的 location / 加 proxy_read_timeout 180s;"
  fi
fi

rollback() {
  echo "健康检查失败，回滚 .env 并重启..." >&2
  cp -p "$BACKUP" "$ENV_FILE"
  "$PM2_BIN" restart "$PM2_APP" --update-env >/dev/null 2>&1 || true
  echo "已回滚到 $BACKUP，请看日志：pm2 logs $PM2_APP --lines 50" >&2
  exit 1
}

echo "===== 重启服务 ====="
"$PM2_BIN" restart "$PM2_APP" --update-env || rollback

echo "===== 健康检查 ====="
OK=0
for i in $(seq 1 15); do
  ROOT=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$HEALTH_BASE/" || echo 000)
  CFG=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$HEALTH_BASE/api/config/home" || echo 000)
  RST=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$HEALTH_BASE/api/restore/status" || echo 000)
  echo "  第 $i 次：/=$ROOT /api/config/home=$CFG /api/restore/status(未登录)=$RST"
  if [ "$ROOT" = "200" ] && [ "$CFG" = "200" ] && [ "$RST" = "401" ]; then OK=1; break; fi
  sleep 2
done
[ "$OK" = "1" ] || rollback

echo "===== 完成 ====="
echo "服务正常。下一步在 App 里登录后打开老照片修复：顶部不应再出现「修复服务暂未开通」，"
echo "选一张照片应能走完上传->修复->对比。备份保留在 $BACKUP，确认无误后可删。"
