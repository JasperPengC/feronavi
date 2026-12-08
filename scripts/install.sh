#!/usr/bin/env bash
# 固定版本引导安装；配置始终交给 Compose 解析，绝不 source/eval。
set -u
umask 077
DEFAULT_VERSION="0.5.0"
action=""
directory="$PWD/feronavi"
version="$DEFAULT_VERSION"
port="3000"
wait_seconds="300"
compose_source=""
explicit_compose=0
skip_pull=0
approved=0
created=0
healthy=0
report_rows=""

help() {
  cat <<'USAGE'
Feronavi 固定版本安装：check / install / diagnose
用法：install.sh ACTION [--directory PATH] [--version X.Y.Z] [--port 3000]
      [--compose-file PATH] [--yes] [--wait-seconds 300] [--skip-pull]
check    只读检查，不创建目录、配置或容器。
install  仅安装到全新或空目录；默认绑定 127.0.0.1。
diagnose 读取对应项目状态，保存有限诊断；不复制环境变量或原始日志。
--skip-pull 仅供显式本地 Compose 的候选验收，所有镜像必须已存在。
先解包固定版本安装附件（包含 Compose），或提供已审阅的 --compose-file。
已有安装请按 UPGRADING.md 备份、升级或恢复；本脚本不自动升级。
USAGE
}
die() { printf '%s\n' "$1" >&2; exit "${2:-1}"; }
if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then help; exit 0; fi
action="${1:-}"; [ "$#" -gt 0 ] && shift
case "$action" in check|install|diagnose) ;; *) die '未知动作：使用 check、install 或 diagnose（--help 查看用法）' 2;; esac
while [ "$#" -gt 0 ]; do
  case "$1" in
    --directory|--version|--port|--wait-seconds|--compose-file)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die "参数 $1 缺少值" 2
      case "$1" in
        --directory) directory="$2";; --version) version="$2";; --port) port="$2";;
        --wait-seconds) wait_seconds="$2";; --compose-file) compose_source="$2"; explicit_compose=1;;
      esac
      shift 2;;
    --yes) approved=1; shift;;
    --skip-pull) skip_pull=1; shift;;
    --help|-h) help; exit 0;;
    *) die "未知参数：$1" 2;;
  esac
done
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[A-Za-z0-9][A-Za-z0-9.-]*)?$ ]] && [ "${#version}" -le 64 ] || die '版本必须为固定的有效发布版本，不能使用 latest' 2
[[ "$port" =~ ^[0-9]{1,5}$ ]] || die '端口必须是整数' 2
port=$((10#$port)); [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || die '端口范围为 1024–65535' 2
[[ "$wait_seconds" =~ ^[0-9]{1,4}$ ]] || die '等待秒数必须为 1–3600 的整数' 2
wait_seconds=$((10#$wait_seconds)); [ "$wait_seconds" -ge 1 ] && [ "$wait_seconds" -le 3600 ] || die '等待秒数必须为 1–3600 的整数' 2
[ "$skip_pull" -eq 0 ] || [ "$explicit_compose" -eq 1 ] || die '--skip-pull 必须同时提供候选 --compose-file' 2
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P) || die '无法读取安装脚本目录'
script_path="$script_dir/$(basename -- "${BASH_SOURCE[0]}")"
[ ! -L "$directory" ] || die '安装目录不能是符号链接；请使用明确的实际目录'
parent=$(dirname -- "$directory"); name=$(basename -- "$directory")
[ -d "$parent" ] || die '安装目录的父目录不存在；请先选择已有父目录'
parent=$(cd -- "$parent" && pwd -P) || die '无法读取安装父目录'
directory="$parent/$name"
[ "$name" != "." ] && [ "$name" != ".." ] && [ "$directory" != "/" ] || die '安装目录必须是明确的独立目录'
hash_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 | cut -d ' ' -f 1
  else return 1; fi
}
path_hash=$(printf '%s' "$directory" | hash_stdin) || die '缺少 SHA-256 工具（sha256sum 或 shasum）'
project_name="feronavi-${path_hash:0:16}"
empty_directory() {
  [ ! -e "$directory" ] && return 0
  [ -d "$directory" ] || return 1
  local entry
  for entry in "$directory"/* "$directory"/.[!.]* "$directory"/..?*; do
    if [ -e "$entry" ] || [ -L "$entry" ]; then return 1; fi
  done
  return 0
}
compose() {
  env -u DB_PASSWORD -u APP_PORT -u FERONAVI_VERSION -u FERONAVI_GH_OWNER -u FERONAVI_DB_VERSION -u FERONAVI_CACHE_VERSION \
    docker compose --project-name "$project_name" --project-directory "$directory" \
      --env-file "$directory/.env" -f "$directory/compose.yaml" "$@" 2>/dev/null
}
check_compose() {
  env -u FERONAVI_GH_OWNER -u FERONAVI_DB_VERSION -u FERONAVI_CACHE_VERSION \
    DB_PASSWORD=check-only-placeholder APP_PORT="$port" FERONAVI_VERSION="$version" \
    docker compose --project-name "$project_name" --project-directory "$directory" \
      --env-file /dev/null -f "$compose_source" "$@" 2>/dev/null
}
collect_status() {
  local raw service state health code seen="|"
  healthy=1; report_rows=""
  raw=$(compose ps --all --orphans=false --format '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}') || healthy=0
  while IFS='|' read -r service state health code; do
    case "$service" in app|worker|db|cache) ;; *) continue;; esac
    case "$seen" in *"|$service|"*) healthy=0; continue;; esac
    seen="$seen$service|"
    case "$state" in running|created|exited|restarting|dead|paused|removing) ;; *) state=unknown;; esac
    case "$health" in healthy|unhealthy|starting) ;; *) health=unknown;; esac
    [[ "$code" =~ ^[0-9]{1,3}$ ]] || code=unknown
    [ "$state" = running ] && [ "$health" = healthy ] || healthy=0
    report_rows="$report_rows$service  $state  $health  $code
"
  done <<< "$raw"
  for service in app worker db cache; do
    case "$seen" in *"|$service|"*) ;; *) healthy=0; report_rows="$report_rows$service  missing  unknown  unknown
";; esac
  done
}
diagnose() {
  [ -f "$directory/.env" ] && [ -f "$directory/compose.yaml" ] || { printf '%s\n' '没有对应的安装配置；未读取其他项目。' >&2; return 1; }
  if [ -f "$directory/.feronavi-installed" ]; then
    local saved_project
    saved_project=$(awk -F= '$1 == "project" {print $2; exit}' "$directory/.feronavi-installed")
    [[ "$saved_project" =~ ^feronavi-[a-f0-9]{16}$ ]] || { printf '%s\n' '安装项目标记无效；请按 UPGRADING.md 核对原项目名。' >&2; return 1; }
    project_name="$saved_project"
  elif [ ! -d "$directory/.feronavi-installing" ]; then
    printf '%s\n' '此目录不是引导安装创建的项目；请使用原目录和原项目名执行 docker compose ps，见 UPGRADING.md。' >&2
    return 1
  fi
  [ ! -L "$directory/diagnostics.txt" ] || { printf '%s\n' '诊断输出不能是符号链接。' >&2; return 1; }
  collect_status
  local saved_port
  saved_port=$(awk -F= '$1 == "APP_PORT" {print $2; exit}' "$directory/.env")
  if [[ "$saved_port" =~ ^[0-9]{1,5}$ ]]; then
    saved_port=$((10#$saved_port)); [ "$saved_port" -ge 1024 ] && [ "$saved_port" -le 65535 ] || saved_port=unknown
  else saved_port=unknown; fi
  {
    printf 'Feronavi 项目：%s\n' "$project_name"
    printf '访问地址：http://127.0.0.1:%s/setup\n' "$saved_port"
    printf '%s\n' '服务  状态  健康  退出码' "$report_rows"
    printf '%s\n' '结果仅包含服务状态；未复制原始日志、环境变量或业务正文。'
    printf '%s\n' '下一步：核对四服务健康与 /health；已有数据先按 UPGRADING.md 备份和恢复。'
    printf '重读诊断：bash %q diagnose --directory %q\n' "$script_path" "$directory"
  } > "$directory/diagnostics.txt" || return 1
  chmod 600 "$directory/diagnostics.txt" || return 1
  printf '诊断已保存：%s/diagnostics.txt\n' "$directory"
}
trap 'result=$?; if [ "$result" -ne 0 ] && [ "$created" -eq 1 ]; then diagnose || true; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ "$action" = diagnose ]; then
  command -v docker >/dev/null 2>&1 || die '缺少 Docker，未读取任何其他项目'
  diagnose; exit $?
fi
empty_directory || die '目录已有安装或其他文件；拒绝覆盖。请按 UPGRADING.md 备份、升级或恢复。'
[ "$(uname -s)" = Linux ] || die '引导安装需要 Linux amd64 或 arm64；当前系统不适用'
case "$(uname -m)" in x86_64|amd64|aarch64|arm64) ;; *) die '引导安装需要 Linux amd64 或 arm64；当前架构不适用';; esac
command -v docker >/dev/null 2>&1 || die '缺少 Docker；请先安装 Docker Engine 和 Compose，本脚本不提权安装'
engine=$(docker info --format '{{.OSType}}|{{.Architecture}}' 2>/dev/null) || die 'Docker 引擎不可用；未创建安装配置'
case "$engine" in
  'linux|x86_64'|'linux|amd64') engine_arch=amd64 ;;
  'linux|aarch64'|'linux|arm64') engine_arch=arm64 ;;
  *) die '需要可用的 Linux amd64 或 arm64 Docker 引擎' ;;
esac
docker compose version --short >/dev/null 2>&1 || die 'Docker Compose 不可用'
if command -v ss >/dev/null 2>&1; then
  listeners=$(ss -H -ltn "sport = :$port" 2>/dev/null) || die '端口检查未知；未创建安装配置'
elif command -v lsof >/dev/null 2>&1; then
  listeners=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>&1); port_result=$?
  # lsof 的 1 同时用于无匹配和工具错误；带诊断时不能当作空闲。
  if [ "$port_result" -ne 0 ] && { [ "$port_result" -ne 1 ] || [ -n "$listeners" ]; }; then
    die '端口检查未知；未创建安装配置'
  fi
else die '端口检查未知：缺少 ss 或 lsof，未创建安装配置'; fi
[ -z "$listeners" ] || die '所选端口已被监听；请选择其他端口，不会停止现有服务'
free_kb=$(df -Pk "$parent" 2>/dev/null | awk 'NR == 2 {print $4}')
if [[ "$free_kb" =~ ^[0-9]+$ ]]; then printf '磁盘可用：%s KB（未声明未经实测的最低资源要求）\n' "$free_kb"
else printf '%s\n' '磁盘余量：未知；请自行核对。'; fi
if [ -z "$compose_source" ]; then
  if [ -f "$script_dir/compose.yaml" ]; then compose_source="$script_dir/compose.yaml"
  elif [ -f "$script_dir/../compose.yaml" ]; then compose_source="$script_dir/../compose.yaml"
  else die '缺少固定版本 Compose；请先解包安装附件，或提供已审阅的 --compose-file'; fi
fi
[ -f "$compose_source" ] || die 'Compose 文件不存在'
services=$(check_compose config --services) || die 'Compose 配置无法解析，未创建安装配置'
service_count=0
for service in $services; do
  case "$service" in app|worker|db|cache) service_count=$((service_count+1));; *) die '安装 Compose 必须只包含 app、worker、db、cache 四个服务';; esac
done
[ "$service_count" -eq 4 ] || die '安装 Compose 必须包含完整的四个服务'
compose_hash=$(hash_stdin < "$compose_source") || die '无法校验 Compose 文件'
if [ "$skip_pull" -eq 1 ]; then
  images=$(check_compose config --images) || die '无法读取候选镜像清单'
  [ -n "$images" ] || die '候选镜像清单为空'
  for image in $images; do
    platform=$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}' 2>/dev/null) || die '本地候选镜像缺失；未创建安装配置'
    [ "$platform" = "linux/$engine_arch" ] || die "本地候选镜像架构必须与 Docker 引擎一致：Linux $engine_arch"
  done
  printf '%s\n' '镜像访问：显式候选本地镜像已核对，不拉取。'
else printf '%s\n' '镜像访问：将由安装拉取阶段实际核实；只读检查尚未验证远端可达。'; fi
printf '检查完成：Linux %s；固定版本 %s；127.0.0.1:%s；项目 %s\n' "$engine_arch" "$version" "$port" "$project_name"
[ "$action" = check ] && exit 0
printf '%s\n' '安装计划：创建限制权限的配置 → 拉取固定镜像 → 启动四服务 → 等待全部健康。失败保留配置与诊断，不自动删除数据卷。'
if [ "$approved" -eq 0 ]; then
  printf '%s' '输入 yes 确认安装：'
  IFS= read -r answer || die '安装未确认；未创建目录'
  [ "$answer" = yes ] || die '安装已取消；未创建目录'
fi
empty_directory || die '确认期间目录已有内容；拒绝覆盖。请按 UPGRADING.md 操作。'
[ "$(hash_stdin < "$compose_source")" = "$compose_hash" ] || die '确认期间 Compose 已变化；请重新检查'
[ -d "$directory" ] || mkdir -- "$directory" || die '无法创建安装目录'
mkdir -- "$directory/.feronavi-installing" || die '安装已经进行或目录存在冲突'
# 取到自己的空锁后再核对，外部新增文件时不改权限或继续写配置。
conflict=0
[ -d "$directory" ] && [ ! -L "$directory" ] || conflict=1
for entry in "$directory"/* "$directory"/.[!.]* "$directory"/..?*; do
  [ "$entry" = "$directory/.feronavi-installing" ] && continue
  if [ -e "$entry" ] || [ -L "$entry" ]; then conflict=1; break; fi
done
if [ "$conflict" -ne 0 ]; then
  rmdir -- "$directory/.feronavi-installing" 2>/dev/null || true
  die '取得安装锁期间目录已有内容；拒绝写入或更改权限'
fi
chmod 700 "$directory" || { rmdir -- "$directory/.feronavi-installing"; die '无法限制安装目录权限'; }
created=1
password=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
[[ "$password" =~ ^[a-f0-9]{48}$ ]] || die '无法生成随机数据库口令'
(set -C; printf 'DB_PASSWORD=%s\nAPP_PORT=%s\nFERONAVI_VERSION=%s\n' "$password" "$port" "$version" > "$directory/.env") || die '配置文件已存在或无法写入；拒绝覆盖'
(set -C; cat -- "$compose_source" > "$directory/compose.yaml") || die 'Compose 文件已存在或无法写入；拒绝覆盖'
password=""
if [ "$skip_pull" -eq 0 ]; then printf '%s\n' '阶段：拉取镜像'; compose pull > /dev/null || die '拉取镜像失败；保留配置并生成有限诊断'; fi
printf '%s\n' '阶段：启动四服务'
compose up -d --pull never > /dev/null || die '服务启动失败；保留配置并生成有限诊断'
printf '阶段：等待四服务健康，最多 %s 秒\n' "$wait_seconds"
started=$SECONDS
while :; do
  collect_status
  [ "$healthy" -eq 1 ] && break
  [ "$((SECONDS-started))" -lt "$wait_seconds" ] || die '服务尚未全部健康；等待超时，保留配置并生成有限诊断'
  sleep 1
done
printf 'version=%s\nport=%s\nproject=%s\n' "$version" "$port" "$project_name" > "$directory/.feronavi-installed" || die '无法保存安装标记'
diagnose || die '服务健康，但无法保存诊断，请核对目录权限'
rmdir -- "$directory/.feronavi-installing" || die '服务健康，但安装状态目录无法关闭，请核对目录权限'
printf '安装成功：四服务均已健康。打开 http://127.0.0.1:%s/setup 完成个人或团队首次设置。\n' "$port"
