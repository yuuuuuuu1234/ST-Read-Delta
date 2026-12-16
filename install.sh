#!/usr/bin/env bash
# 酒馆读取加速 · 服务端组件一键安装（给酒馆所在服务器的管理员用）
#
# 最简单的用法：在服务器上直接运行插件面板「复制给服务器管理员」生成的那一行，例如
#   curl -fsSL https://raw.githubusercontent.com/<用户>/<仓库>/main/install.sh | RD_REPO=<用户>/<仓库> bash
# 或者运行任意用户扩展目录里的这个文件：
#   bash 酒馆目录/data/<用户名>/extensions/ST-Read-Delta/install.sh
#
# 脚本只做三件事：
#   1. 把 st-read-delta.mjs 复制到酒馆的 plugins/
#   2. 把 config.yaml 的 enableServerPlugins 设为 true（先备份为 config.yaml.bak-read-delta）
#   3. 重启酒馆（systemd / pm2 / Docker 自动重启，其他情况会提示手动重启）
# 不修改聊天、设置、角色卡，可以重复运行。
#
# 可选环境变量：
#   RD_ST=/path/to/SillyTavern   指定酒馆目录（自动查找失败时使用）
#   RD_REPO=用户/仓库  RD_BRANCH=main   本机找不到插件文件时，从这个 GitHub 仓库下载
#   RD_CONTAINER=容器名           Docker 部署时指定容器

set -u
say() { printf '%s\n' "$*"; }
fail() { say ""; say "安装失败：$*"; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
MARK='ST Read Delta'

is_st_root() {
    [ -n "${1:-}" ] && [ -f "$1/server.js" ] && [ -f "$1/package.json" ] &&
        grep -qi '"name": *"sillytavern"' "$1/package.json" 2>/dev/null
}
walk_up() {
    local d="$1"
    while [ -n "$d" ] && [ "$d" != "/" ]; do
        if is_st_root "$d"; then printf '%s\n' "$d"; return 0; fi
        d="$(dirname "$d")"
    done
    return 1
}
valid_plugin() { [ -s "$1" ] && grep -q "$MARK" "$1" 2>/dev/null && grep -q 'export async function init' "$1" 2>/dev/null; }

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

# ---------------------------------------------------------------- 找酒馆目录
find_st_root() {
    local c
    if [ -n "${RD_ST:-}" ]; then is_st_root "$RD_ST" && { (cd "$RD_ST" && pwd); return 0; }; fail "RD_ST=$RD_ST 不是酒馆目录。"; fi
    [ -n "$SCRIPT_DIR" ] && walk_up "$SCRIPT_DIR" && return 0
    walk_up "$PWD" && return 0
    # 正在运行的 systemd 服务
    if have systemctl; then
        for u in $(systemctl list-units --type=service --state=running --no-legend 2>/dev/null | awk '{print $1}'); do
            c="$(systemctl show -p WorkingDirectory --value "$u" 2>/dev/null)"
            is_st_root "$c" && { printf '%s\n' "$c"; return 0; }
        done
    fi
    # pm2
    if have pm2; then
        for c in $(pm2 jlist 2>/dev/null | grep -o '"pm_cwd":"[^"]*"' | cut -d'"' -f4); do
            is_st_root "$c" && { printf '%s\n' "$c"; return 0; }
        done
    fi
    # 正在运行的 node server.js 进程（Linux）
    for p in $(ps -eo pid=,args= 2>/dev/null | awk '/node/ && /server\.js/ {print $1}'); do
        c="$(readlink "/proc/$p/cwd" 2>/dev/null)"
        is_st_root "$c" && { printf '%s\n' "$c"; return 0; }
    done
    # 常见位置
    for c in "$HOME/SillyTavern" /root/SillyTavern /opt/SillyTavern /srv/SillyTavern /home/*/SillyTavern "$HOME"/*/SillyTavern /data/SillyTavern; do
        is_st_root "$c" && { printf '%s\n' "$c"; return 0; }
    done
    return 1
}

# ---------------------------------------------------------------- 找插件文件
TMP_PLUGIN=""
find_plugin_source() {
    local root="${1:-}" f best=""
    if [ -n "$SCRIPT_DIR" ] && valid_plugin "$SCRIPT_DIR/server/st-read-delta.mjs"; then
        printf '%s\n' "$SCRIPT_DIR/server/st-read-delta.mjs"; return 0
    fi
    if [ -n "$root" ]; then
        # 任意用户已装好的前端扩展里都带着服务端文件，取最新的一份
        for f in "$root"/data/*/extensions/*/server/st-read-delta.mjs "$root"/public/scripts/extensions/third-party/*/server/st-read-delta.mjs; do
            valid_plugin "$f" || continue
            if [ -z "$best" ] || [ "$f" -nt "$best" ]; then best="$f"; fi
        done
        [ -n "$best" ] && { printf '%s\n' "$best"; return 0; }
    fi
    if [ -n "${RD_REPO:-}" ] || [ -n "${RD_BASE:-}" ]; then
        local base="${RD_BASE:-https://raw.githubusercontent.com/${RD_REPO}/${RD_BRANCH:-main}}"
        TMP_PLUGIN="$(mktemp 2>/dev/null || echo /tmp/st-read-delta.$$)"
        if have curl; then curl -fsSL "$base/server/st-read-delta.mjs" -o "$TMP_PLUGIN" 2>/dev/null
        elif have wget; then wget -qO "$TMP_PLUGIN" "$base/server/st-read-delta.mjs" 2>/dev/null
        fi
        valid_plugin "$TMP_PLUGIN" && { printf '%s\n' "$TMP_PLUGIN"; return 0; }
        rm -f "$TMP_PLUGIN"
    fi
    return 1
}
cleanup() { [ -n "$TMP_PLUGIN" ] && rm -f "$TMP_PLUGIN"; }
trap cleanup EXIT

# 需要时用 sudo 写文件
SUDO=""
need_write() {
    if [ -w "$1" ]; then SUDO=""; return 0; fi
    if [ "$(id -u)" != 0 ] && have sudo; then SUDO="sudo"; return 0; fi
    fail "没有权限写入 $1，请用有权限的账号运行。"
}

# ================================================================ Docker 部署
docker_install() {
    local cid="$1" src inner
    say "检测到 Docker 部署的酒馆：容器 $cid"
    inner="$(docker exec "$cid" sh -c 'for f in data/*/extensions/*/server/st-read-delta.mjs public/scripts/extensions/third-party/*/server/st-read-delta.mjs; do [ -f "$f" ] && echo "$f"; done | head -1' 2>/dev/null)"
    if [ -n "$inner" ]; then
        docker exec "$cid" sh -c "cp '$inner' plugins/st-read-delta.mjs" || fail "无法复制到容器的 plugins/"
    else
        src="$(find_plugin_source "")" || fail "容器里没有找到已安装的前端扩展，也没有提供 RD_REPO。请先在酒馆里安装前端扩展再运行。"
        docker cp "$src" "$cid:/home/node/app/plugins/st-read-delta.mjs" || fail "docker cp 失败"
    fi
    say "已复制服务端文件到容器的 plugins/"
    docker exec "$cid" sh -c '
        f=config/config.yaml
        [ -f "$f" ] || exit 3
        grep -q "^enableServerPlugins: *true" "$f" && exit 0
        cp "$f" "$f.bak-read-delta"
        if grep -q "^enableServerPlugins:" "$f"; then
            sed -i "s/^enableServerPlugins:.*/enableServerPlugins: true/" "$f"
        else
            printf "\nenableServerPlugins: true\n" >> "$f"
        fi' || fail "无法修改容器里的 config/config.yaml"
    say "enableServerPlugins 已为 true"
    say "正在重启容器 ..."
    docker restart "$cid" >/dev/null || fail "重启容器失败，请手动重启。"
    say ""
    say "安装完成。等二三十秒后从首页重新打开酒馆，面板应显示「已检测到增量脚本」。"
    say "提示：如果 plugins 目录没有挂载到宿主机，重建容器后需要重新运行本脚本。"
    exit 0
}

# ================================================================ 主流程
say "酒馆读取加速 · 服务端组件安装"
ST="$(find_st_root)" || ST=""

if [ -z "$ST" ] && have docker; then
    CID="${RD_CONTAINER:-$(docker ps --format '{{.ID}} {{.Image}} {{.Names}}' 2>/dev/null | grep -i 'sillytavern' | head -1 | awk '{print $1}')}"
    [ -n "$CID" ] && docker_install "$CID"
fi
[ -n "$ST" ] || fail "没有找到酒馆目录。请进入酒馆目录后再运行，或在命令前加上 RD_ST=/酒馆/所在/路径"
say "酒馆目录：$ST"

SRC="$(find_plugin_source "$ST")" || fail "没有找到插件文件。请先在酒馆里安装前端扩展，或在命令前加上 RD_REPO=用户/仓库。"

TARGET="$ST/plugins/st-read-delta.mjs"
[ -d "$ST/plugins" ] || { need_write "$ST"; $SUDO mkdir -p "$ST/plugins" || fail "无法创建 plugins/"; }
changed=0
if [ -f "$TARGET" ] && cmp -s "$SRC" "$TARGET"; then
    say "服务端文件已是最新。"
else
    need_write "$ST/plugins"
    $SUDO cp "$SRC" "$TARGET" || fail "无法写入 $TARGET"
    say "已复制服务端文件到 plugins/st-read-delta.mjs"
    changed=1
fi

CONFIG="$ST/config.yaml"
[ -f "$CONFIG" ] || fail "还没有 config.yaml（酒馆首次启动时才会生成）。请先启动一次酒馆，再重新运行。"
if grep -q '^enableServerPlugins: *true' "$CONFIG"; then
    say "enableServerPlugins 已为 true"
else
    need_write "$CONFIG"
    tmp="$(mktemp 2>/dev/null || echo /tmp/rd-config.$$)"
    if grep -q '^enableServerPlugins:' "$CONFIG"; then
        awk '/^enableServerPlugins:/ { print "enableServerPlugins: true"; next } { print }' "$CONFIG" > "$tmp"
    else
        { cat "$CONFIG"; printf '\nenableServerPlugins: true\n'; } > "$tmp"
    fi
    $SUDO cp "$CONFIG" "$CONFIG.bak-read-delta" && $SUDO sh -c "cat '$tmp' > '$CONFIG'" || fail "无法修改 config.yaml"
    rm -f "$tmp"
    say "已把 enableServerPlugins 设为 true（原文件备份为 config.yaml.bak-read-delta）"
    changed=1
fi

if [ "$changed" = 0 ]; then
    say ""
    say "无需更改。若面板仍显示「前端模式」，请重启酒馆后从首页重新打开。"
    exit 0
fi

restarted=0
if have systemctl; then
    for u in $(systemctl list-units --type=service --state=running --no-legend 2>/dev/null | awk '{print $1}'); do
        if [ "$(systemctl show -p WorkingDirectory --value "$u" 2>/dev/null)" = "$ST" ]; then
            say "正在重启 systemd 服务 $u ..."
            if [ "$(id -u)" = 0 ]; then systemctl restart "$u"; else sudo systemctl restart "$u"; fi && restarted=1
            break
        fi
    done
fi
if [ "$restarted" = 0 ] && have pm2; then
    name="$(pm2 jlist 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const p=JSON.parse(s).find(x=>(x.pm2_env&&x.pm2_env.pm_cwd||"").replace(/\/$/,"")===process.argv[1]);if(p)console.log(p.name)}catch(e){}})' "$ST" 2>/dev/null)"
    if [ -n "$name" ]; then
        say "正在重启 pm2 进程 $name ..."
        pm2 restart "$name" >/dev/null && restarted=1
    fi
fi

say ""
if [ "$restarted" = 1 ]; then
    say "安装完成。等十几秒后从首页重新打开酒馆，面板应显示「已检测到增量脚本」。"
else
    say "安装完成，但没能自动重启。请手动重启酒馆（例如在运行酒馆的终端按 Ctrl+C 后重新启动），然后从首页重新打开。"
fi
say "卸载：删除 $TARGET 后重启酒馆即可，或在插件面板里一键卸载。"
