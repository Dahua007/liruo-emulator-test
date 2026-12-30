#!/bin/bash
# 礼若 H5 预览站部署 v4（东京服务器）
# v2 路由注入生效但 /preview/ 返回 403：多为解压文件权限（www-data 无读/执行）
# 或 alias+try_files 已知坑。v3 完整重做注入，并：
#   1. 文件改部署到 /var/www/preview，snippet 用 root 代替 alias；
#   2. 目录链 chmod 755、文件 644、chown www-data；
#   3. 验证首页 + index.html + 一个静态资源，失败打印 nginx error log 再回滚。
set -u
echo "=== 礼若 H5 预览站部署 v4 ==="
SHA="${PREVIEW_SHA:-42ebd81f52497f78df5c71f6d30684fc0d73a036b751d545a70d749c7dd645d1}"
DEST="${PREVIEW_DEST:-/var/www/preview}"
OLD_DEST="/var/www/liruo-preview"
NGINX_DIR="${NGINX_DIR:-/etc/nginx}"
SNIPPET="$NGINX_DIR/snippets/liruo-preview.conf"
BACKUP_DIR="$NGINX_DIR/backups-preview"
ERROR_LOG="${NGINX_ERROR_LOG:-/var/log/nginx/error.log}"
VERIFY_BASE="${VERIFY_BASE:-https://app.linshan.xyz}"
TS=$(date +%Y%m%d%H%M%S)
TMP=$(mktemp -d)
CHANGED="$TMP/changed.txt"; : > "$CHANGED"
SNIPPET_BAK=""

# 1. 下载 H5 包（多镜像重试；PREVIEW_B64_SRC 仅供本地模拟）
ok=0
if [ -n "${PREVIEW_B64_SRC:-}" ] && [ -s "$PREVIEW_B64_SRC" ]; then
  cp "$PREVIEW_B64_SRC" "$TMP/p.b64" && ok=1
else
  for M in cdn.jsdelivr.net fastly.jsdelivr.net gcore.jsdelivr.net testingcf.jsdelivr.net; do
    echo "尝试镜像 $M ..."
    if curl -fsSL -m 60 "https://$M/gh/Dahua007/liruo-emulator-test@main/deploy/preview-h5-v4.zip.b64" -o "$TMP/p.b64" && [ -s "$TMP/p.b64" ]; then ok=1; break; fi
  done
fi
[ "$ok" = 1 ] || { echo "X 下载失败，未做任何改动（仓库需临时 Public）"; exit 1; }
base64 -d "$TMP/p.b64" > "$TMP/p.zip" || { echo "X 解码失败，未做任何改动"; exit 1; }
echo "$SHA  $TMP/p.zip" | sha256sum -c - >/dev/null || { echo "X 校验不通过，未做任何改动"; exit 1; }
echo "下载校验通过"
command -v unzip >/dev/null || apt-get install -y unzip >/dev/null 2>&1
mkdir -p "$DEST"
rm -rf "${DEST:?}"/*
unzip -qo "$TMP/p.zip" -d "$DEST" || { echo "X 解压失败"; exit 1; }
[ -f "$DEST/index.html" ] || { echo "X index.html 缺失"; exit 1; }
echo "H5 文件已更新到 $DEST"

# 2. 权限修复：目录链 755、子目录 755、文件 644、属主 www-data
echo "修复权限（目录 755 / 文件 644）..."
chmod 755 "$DEST" "$(dirname "$DEST")" "$(dirname "$(dirname "$DEST")")" 2>/dev/null
find "$DEST" -type d -exec chmod 755 {} +
find "$DEST" -type f -exec chmod 644 {} +
if id www-data >/dev/null 2>&1; then
  chown -R www-data:www-data "$DEST" 2>/dev/null || chown -R www-data "$DEST" 2>/dev/null || echo "提示：chown www-data 未成功，靠 755/644 权限读取"
fi
[ -d "$OLD_DEST" ] && chmod 755 "$OLD_DEST" 2>/dev/null
echo "目录链权限："
ls -ld /var /var/www "$DEST" "$DEST/index.html" 2>/dev/null
command -v namei >/dev/null && namei -l "$DEST/index.html" 2>/dev/null

# 3. 写 location 片段（root 代替 alias，避开 alias+try_files 坑）
mkdir -p "$NGINX_DIR/snippets" "$BACKUP_DIR"
if [ -f "$SNIPPET" ]; then
  SNIPPET_BAK="$BACKUP_DIR/liruo-preview.conf.bak-preview4-$TS"
  cp "$SNIPPET" "$SNIPPET_BAK"
fi
WWW_ROOT=$(dirname "$DEST")
cat > "$SNIPPET" <<EOF
# liruo-preview
location = /preview { return 301 /preview/; }
location /preview/ {
    root $WWW_ROOT;
    index index.html;
    add_header Cache-Control "no-cache";
    try_files \$uri \$uri/ /preview/index.html;
}
location /assets/ { root $DEST; }
location /static/ { root $DEST; }
EOF
echo "已写 snippet: $SNIPPET"

# 4. 注入 include 到所有匹配的 server 块（幂等，先备份，记录改动供回滚）
NGINX_DIR="$NGINX_DIR" SNIPPET="$SNIPPET" python3 - "$TS" "$CHANGED" <<'PY'
import os, re, sys, glob
ts, changed_file = sys.argv[1], sys.argv[2]
nginx_dir = os.environ["NGINX_DIR"]
snippet = os.environ["SNIPPET"]
include_line = f"    include {snippet}; # liruo-preview\n"
backup_dir = os.path.join(nginx_dir, "backups-preview")
os.makedirs(backup_dir, exist_ok=True)
# 把 sites-enabled/conf.d 里的旧备份移走：nginx 会 include 它们，造成 conflicting server name
for pat in (f"{nginx_dir}/sites-enabled/*.bak*", f"{nginx_dir}/conf.d/*.bak*"):
    for p in glob.glob(pat):
        dst = os.path.join(backup_dir, os.path.basename(p))
        os.rename(p, dst)
        print(f"旧备份移出 include 目录: {p} -> {dst}")
candidates = []
for pat in (f"{nginx_dir}/sites-enabled/*", f"{nginx_dir}/conf.d/*.conf", f"{nginx_dir}/nginx.conf"):
    candidates += [p for p in glob.glob(pat) if os.path.isfile(p) and ".bak" not in os.path.basename(p)]
changed = []
for path in candidates:
    try:
        s = open(path).read()
    except Exception:
        continue
    if "app.linshan.xyz" not in s:
        continue
    # 清理 v1 内联 location 残留，避免与 include 重复定义
    if "# liruo-preview" in s and "liruo-preview.conf" not in s:
        s2 = re.sub(r'\n[ \t]*# liruo-preview\n(?:[ \t]*location[^\n]*\n)+', '\n', s)
        if s2 != s:
            print(f"已清理 {path} 中 v1 内联 location")
            s = s2
    out, i, modified = [], 0, False
    while True:
        m = re.search(r'\bserver\s*\{', s[i:])
        if not m:
            out.append(s[i:]); break
        start = i + m.start(); brace = i + m.end() - 1
        depth, j = 0, brace
        while j < len(s):
            if s[j] == '{': depth += 1
            elif s[j] == '}':
                depth -= 1
                if depth == 0: break
            j += 1
        block = s[start:j+1]
        out.append(s[i:start])
        if re.search(r'server_name[^;]*\bapp\.linshan\.xyz\b', block) and "liruo-preview.conf" not in block:
            block = block[:-1].rstrip() + "\n" + include_line + "}\n"
            modified = True
            print(f"注入 include -> {path} 的一个 app.linshan.xyz server 块")
        out.append(block)
        i = j + 1
    if modified:
        bak = os.path.join(backup_dir, os.path.basename(path) + f".bak-preview4-{ts}")
        open(bak, "w").write(s)
        open(path, "w").write("".join(out))
        changed.append(path)
        print(f"已备份 {bak}")
open(changed_file, "w").write("\n".join(changed) + ("\n" if changed else ""))
if not changed:
    print("未找到需要注入的 server 块（可能已注入过，幂等跳过）")
PY

rollback() {
  echo "回滚 nginx 配置..."
  while IFS= read -r f || [ -n "$f" ]; do
    bak="$BACKUP_DIR/$(basename "$f").bak-preview4-$TS"
    [ -n "$f" ] && [ -f "$bak" ] && cp "$bak" "$f" && echo "已恢复 $f"
  done < "$CHANGED"
  [ -n "$SNIPPET_BAK" ] && [ -f "$SNIPPET_BAK" ] && cp "$SNIPPET_BAK" "$SNIPPET" && echo "已恢复旧 snippet"
  nginx -t >/dev/null 2>&1 && (systemctl reload nginx 2>/dev/null || nginx -s reload)
}

# 5. 校验并 reload
if ! nginx -t; then
  echo "X nginx 配置校验失败"
  rollback
  exit 1
fi
systemctl reload nginx 2>/dev/null || nginx -s reload
echo "nginx 已 reload"

# 6. 验证：首页 + index.html + 一个静态资源
sleep 1
fail=0
for url in "$VERIFY_BASE/preview/" "$VERIFY_BASE/preview/index.html"; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$url")
  echo "验证 $url -> $code"
  [ "$code" = 200 ] || fail=1
done
asset=$(find "$DEST/assets" -type f 2>/dev/null | head -1)
if [ -n "$asset" ]; then
  rel=${asset#"$DEST"/}
  code=$(curl -s -o /dev/null -w '%{http_code}' "$VERIFY_BASE/preview/$rel")
  echo "验证 $VERIFY_BASE/preview/$rel -> $code"
  [ "$code" = 200 ] || fail=1
fi
if [ "$fail" = 0 ]; then
  echo "=== 部署完成：手机浏览器打开 https://app.linshan.xyz/preview/ ==="
else
  echo "X 验证未通过，nginx error log 最后 20 行："
  tail -20 "$ERROR_LOG" 2>/dev/null || echo "（无 error log: $ERROR_LOG）"
  echo "目录链权限："
  ls -ld /var /var/www "$DEST" "$DEST/index.html" 2>/dev/null
  nginx -T 2>/dev/null | grep -n -B2 -A2 "preview" | head -40
  rollback
  exit 1
fi
