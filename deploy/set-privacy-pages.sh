#!/bin/bash
# 礼若隐私/条款/主页部署：下载到服务端 uploads/（app.js 已有 /uploads 静态中间件，无需改服务端代码）
set -u
DEST=/www/wwwroot/chanlin/server/uploads
mkdir -p "$DEST"
MIRRORS="https://cdn.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main/deploy https://fastly.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main/deploy https://gcore.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main/deploy https://cdn.statically.io/gh/Dahua007/liruo-emulator-test@main/deploy"
for f in privacy.html terms.html index.html; do
  ok=0
  for m in $MIRRORS; do
    for i in 1 2 3 4 5; do
      if curl -fsSL --connect-timeout 10 --max-time 30 "$m/$f" -o "$DEST/$f.tmp"; then ok=1; break 2; fi
      sleep 2
    done
  done
  if [ $ok -ne 1 ]; then echo "下载失败: $f"; rm -f "$DEST/$f.tmp"; exit 1; fi
  mv "$DEST/$f.tmp" "$DEST/$f"; echo "已部署 $f"
done
for f in privacy.html terms.html index.html; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "https://api.linshan.xyz/uploads/$f")
  echo "验证 https://api.linshan.xyz/uploads/$f -> $code"
  [ "$code" = "200" ] || exit 1
done
echo "完成。记得把 GitHub 仓库改回 Private。"
