#!/usr/bin/env bash
set -euo pipefail
umask 077

SERVICE=kaznadzei.service
BRANCH="${UPDATE_BRANCH:-main}"
STATE=(.env db.json db.json.bak server/uploads server/data .runtime telegram-logs.json)

usage() {
  cat <<'EOF'
Использование:
  sudo bash update_kaznadzei_ubuntu.sh
  sudo bash update_kaznadzei_ubuntu.sh <полный SHA коммита>
  sudo bash update_kaznadzei_ubuntu.sh --recover

Без аргументов устанавливается последний опубликованный коммит из main.
При указании SHA коммит должен входить в историю этой ветки репозитория origin.
UPDATE_BRANCH и REPO_URL позволяют указать другую ветку и источник.
Для местной HTTP-проверки порт берётся из службы. Переопределение: sudo env PORT=5000 bash ...
Проводите обновление в окно обслуживания с закрытым входящим трафиком к приложению.
При нехватке места скрипт убирает остатки подготовки старых релизов. Для службы,
запускающей server.js напрямую, также освобождает место от зависимостей сборки клиента.
Резервные архивы, предыдущие релизы и незавершённые операции сохраняются.
--recover возвращает предыдущую версию после аварийно прерванного обновления.
EOF
}

fail() {
  printf 'Ошибка: %s\n' "$*" >&2
  exit 1
}

as_builder() {
  runuser -u "$builder" -- "$@"
}

live_git() {
  as_builder git -c "safe.directory=$app" --no-optional-locks -C "$app" "$@"
}

candidate_git() {
  as_builder git -C "$candidate" "$@"
}

check_live_checkout() {
  local current changes
  current=$(live_git rev-parse --verify HEAD)
  [[ "$current" == "$installed_commit" ]] || fail 'Установленная версия изменилась во время сборки.'
  changes=$(live_git status --porcelain --untracked-files=no -- . "${state_exclusions[@]}")
  if [[ -n "$changes" ]]; then
    printf '%s\n' "$changes" >&2
    fail 'В рабочем каталоге изменены отслеживаемые файлы. Сохраните эти правки перед обновлением.'
  fi
}

free_space_kb() {
  local free_kb
  free_kb=$(df -Pk -- "$deploy_root" | awk 'END { print $4 }')
  [[ "$free_kb" =~ ^[0-9]+$ ]] || fail 'Не удалось определить свободное место.'
  printf '%s\n' "$free_kb"
}

remove_build_directory() (
  local target=$1 directory leaf mounts mount
  [[ -d "$target" && ! -L "$target" ]] || return 0
  directory=${target%/*}
  leaf="./${target##*/}"
  cd -P -- "$directory" || return 0
  [[ "$(pwd -P)" == "$directory" && -d "$leaf" && ! -L "$leaf" ]] || return 0
  [[ "$(stat -c %d -- "$leaf")" == "$deploy_device" ]] || return 0
  mounts=$(findmnt --all --raw --noheadings --output TARGET) || return 0
  while IFS= read -r mount; do
    printf -v mount '%b' "$mount"
    [[ "$mount" != "$target" && "$mount" != "$target/"* ]] || return 0
    if [[ "$target" == "$mount/"* ]] &&
       [[ "$mount" == "$deploy_root" || "$mount" == "$deploy_root/"* || "$mount" == "$app" || "$mount" == "$app/"* ]]; then
      return 0
    fi
  done <<< "$mounts"

  if rm -rf --one-file-system -- "$leaf"; then
    printf '[место] Удалён каталог сборки %s\n' "$target"
  else
    printf '[место] Не удалось полностью очистить %s\n' "$target" >&2
  fi
)

reclaim_space() {
  local required_kb=$1 release name uid mode free_kb exec_start
  local -a built_releases=()
  for release in "$deploy_root"/release.*; do
    name=${release##*/}
    [[ "$name" =~ ^release\.[0-9]{8}T[0-9]{6}Z\.[[:alnum:]]{8}$ ]] || continue
    [[ "$release" != "${job:-}" && -d "$release" && ! -L "$release" ]] || continue
    [[ ! -e "$release/pending" && ! -L "$release/pending" ]] || continue
    read -r uid mode < <(stat -c '%u %a' -- "$release") || continue
    [[ "$uid" == 0 ]] && (( (8#$mode & 0022) == 0 )) || continue
    remove_build_directory "$release/candidate"
    remove_build_directory "$release/npm-cache"
    rmdir -- "$release" 2>/dev/null || true
    built_releases+=("$release/failed-release" "$release/previous")
    free_kb=$(free_space_kb)
    if (( free_kb >= required_kb )); then return 0; fi
  done

  exec_start=$(systemctl show --property=ExecStart --value "$SERVICE")
  # Служба Node раздаёт client/build. Другие команды запуска могут использовать client/node_modules.
  if [[ "$exec_start" == *'argv[]=/usr/bin/node server.js ;'* ||
        "$exec_start" == *"argv[]=/usr/bin/node $app/server.js ;"* ]]; then
    for release in "${built_releases[@]}" "$app"; do
      [[ -s "$release/client/build/index.html" && -f "$release/client/package-lock.json" ]] || continue
      remove_build_directory "$release/client/node_modules"
      free_kb=$(free_space_kb)
      if (( free_kb >= required_kb )); then return 0; fi
    done
  fi
  return 0
}

check_space() {
  local required_kb=$1 stage=$2 free_kb
  free_kb=$(free_space_kb)
  printf '[место] %s: доступно %s КиБ, нужно %s КиБ.\n' "$stage" "$free_kb" "$required_kb"
  if (( free_kb < required_kb )) && [[ -z ${job:-} || ( ! -e "$job/pending" && ! -L "$job/pending" ) ]]; then
    reclaim_space "$required_kb"
    free_kb=$(free_space_kb)
    printf '[место] После очистки доступно %s КиБ.\n' "$free_kb"
  fi
  (( free_kb >= required_kb )) ||
    fail "В $deploy_root нужно не менее $required_kb КиБ свободного места ($stage), доступно $free_kb КиБ."
}

plan_snapshot() {
  local path links total_kb
  local -a paths=() absolute_paths=()
  [[ -f "$app/.env" && -f "$app/db.json" ]] || fail 'В рабочем каталоге нужны .env и db.json.'
  [[ -d "$app/server" && ! -L "$app/server" ]] || fail 'Каталог server должен находиться внутри приложения.'
  for path in "${STATE[@]}"; do
    if [[ -L "$app/$path" ]]; then
      fail "Для резервного копирования нужен локальный путь: $app/$path."
    elif [[ -e "$app/$path" ]]; then
      paths+=("$path")
    fi
  done

  [[ ! -L "$app/files" ]] || fail 'Каталог files должен находиться внутри приложения.'
  live_git ls-files --others --exclude-standard -z -- files/ > "$job/custom-files"
  while IFS= read -r -d '' path; do
    [[ ! -e "$candidate/$path" && ! -L "$candidate/$path" ]] || fail "Конфликт локального файла с новым релизом: $path."
    paths+=("$path")
  done < "$job/custom-files"

  for path in "${paths[@]}"; do
    absolute_paths+=("$app/$path")
  done
  links=$(find "${absolute_paths[@]}" -type l -print -quit)
  [[ -z "$links" ]] || fail "Резервная копия не включила бы содержимое ссылки: $links."
  total_kb=$(du -skc --apparent-size -- "${absolute_paths[@]}" | awk 'END { print $1 }')
  check_space "$(( total_kb * 2 + 131072 ))" 'копирование базы и вложений'
  printf '%s\0' "${paths[@]}" > "$job/snapshot-files"
}

detect_port() {
  local pid entry port="${PORT:-}"
  if [[ -z "$port" ]]; then
    pid=$(systemctl show --property=MainPID --value "$SERVICE")
    if [[ "$pid" =~ ^[1-9][0-9]*$ && -r "/proc/$pid/environ" ]]; then
      while IFS= read -r -d '' entry; do
        if [[ "$entry" == PORT=* ]]; then
          port=${entry#PORT=}
          break
        fi
      done < "/proc/$pid/environ"
    fi
  fi
  if [[ -z "$port" ]]; then
    port=$(node -e 'const fs = require("fs");
      const match = fs.readFileSync(process.argv[1], "utf8")
        .match(/^\s*(?:export[ \t]+)?PORT[ \t]*=[ \t]*["\x27]?(\d+)["\x27]?[ \t]*(?:#.*)?$/m);
      process.stdout.write(match ? match[1] : "5000");' "$app/.env")
  fi
  [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) \
    || fail 'Не удалось определить порт приложения. Укажите PORT при запуске.'
  printf '%s\n' "$port"
}

probe() {
  local base="http://127.0.0.1:$1"
  systemctl is-active --quiet "$SERVICE" &&
    curl --noproxy '*' -fsS --max-time 4 "$base/healthz" 2>/dev/null |
      node -e 'let body = "";
        process.stdin.on("data", chunk => { body += chunk; });
        process.stdin.on("end", () => {
          try { process.exitCode = JSON.parse(body).ok === true ? 0 : 1; }
          catch { process.exitCode = 1; }
        });' &&
    curl --noproxy '*' -fsS --max-time 4 "$base/" 2>/dev/null |
      cmp -s -- "$app/client/build/index.html" -
}

wait_until_ready() {
  local port=$1 attempts=${2:-15} attempt
  for (( attempt=1; attempt<=attempts; attempt++ )); do
    if probe "$port"; then
      return 0
    fi
    if (( attempt < attempts )); then sleep 2; fi
  done
  return 1
}

probe_supply_app() {
  local base="http://127.0.0.1:$1" directory="$app/server/telegram-supply"
  local html expected asset digest legacy_url asset_url
  [[ -f "$directory/index.html" ]] || return 0
  expected=$(<"$directory/index.html")
  html=$(curl --noproxy '*' -fsS --max-time 4 "$base/telegram-supply") || return 1
  for asset in mini-app.css mini-app.js; do
    digest=$(sha256sum -- "$directory/$asset") || return 1
    legacy_url="/telegram-supply/$asset"
    asset_url="/telegram-supply/assets/${digest:0:16}/$asset"
    if [[ "$html" == *"\"$asset_url\""* ]]; then
      expected=${expected//"$legacy_url"/"$asset_url"}
    else
      asset_url=$legacy_url
    fi
    curl --noproxy '*' -fsS --max-time 4 "$base$asset_url" |
      cmp -s -- "$directory/$asset" - || return 1
  done
  [[ "$html" == "$expected" ]]
}

rollback() {
  local recovery_job=$1
  printf 'Возвращаю предыдущую версию из %s\n' "$recovery_job" >&2
  if [[ -d "$recovery_job/previous" ]]; then
    systemctl stop "$SERVICE" || return 1
    if [[ -e "$app" ]]; then
      [[ ! -e "$recovery_job/failed-release" ]] || return 1
      mv -T -- "$app" "$recovery_job/failed-release" || return 1
    fi
    mv -T -- "$recovery_job/previous" "$app" || return 1
  fi
  systemctl start "$SERVICE" || return 1
  wait_until_ready "$(<"$recovery_job/port")" || return 1
  rm -- "$recovery_job/pending" || return 1
  printf 'Предыдущая версия запущена. Файлы операции сохранены в %s\n' "$recovery_job" >&2
}

finish() {
  local status=$?
  trap '' HUP INT TERM
  trap - EXIT
  if [[ -f "$job/pending" ]]; then
    if ! rollback "$job"; then
      printf 'Автоматический откат не завершился. Проверьте журнал службы и запустите скрипт с --recover. Каталог: %s\n' "$job" >&2
    fi
    status=1
  fi
  rm -rf --one-file-system -- "$candidate" "$npm_cache" || true
  chmod 0700 -- "$job" || true
  if (( status != 0 )); then
    printf 'Обновление не завершилось. Каталог операции: %s\n' "$job" >&2
  else
    rmdir -- "$job" 2>/dev/null || true
  fi
  exit "$status"
}

request=${1-}
if [[ "$request" == --help || "$request" == -h ]]; then usage; exit 0; fi
if (( $# > 1 )) || { (( $# == 1 )) && [[ "$request" != --recover && ! "$request" =~ ^[0-9a-f]{40}$ ]]; }; then
  usage >&2
  exit 2
fi
[[ "$EUID" == 0 ]] || fail 'Запустите скрипт через sudo.'
for command_name in systemctl runuser flock mountpoint findmnt git node npm curl tar cmp sha256sum; do
  command -v "$command_name" >/dev/null || fail "Команда не найдена: $command_name."
done

work_dir=$(systemctl show --property=WorkingDirectory --value "$SERVICE")
[[ "$work_dir" == /* && "$work_dir" != / ]] || fail "В $SERVICE не задан каталог приложения."
app=$(realpath -m -- "$work_dir")
[[ "$app" == "$work_dir" ]] || fail "WorkingDirectory должен указывать на обычный каталог: $work_dir."
parent=$(dirname -- "$app")
read -r parent_uid parent_mode < <(stat -c '%u %a' -- "$parent")
[[ "$parent_uid" == 0 ]] && (( (8#$parent_mode & 0022) == 0 )) \
  || fail "Родительский каталог $parent должен принадлежать root и быть недоступен для записи другим пользователям."
deploy_root="$parent/.$(basename -- "$app")-deploy"
[[ ! -L "$deploy_root" ]] || fail "Каталог обновлений является символической ссылкой: $deploy_root."
if [[ -d "$deploy_root" ]]; then
  read -r deploy_uid deploy_mode < <(stat -c '%u %a' -- "$deploy_root")
  [[ "$deploy_uid" == 0 ]] && (( (8#$deploy_mode & 0022) == 0 )) \
    || fail "Каталог обновлений должен принадлежать root: $deploy_root."
else
  mkdir -m 0711 -- "$deploy_root"
fi
exec 9>"$deploy_root/lock"
flock -n 9 || fail 'Уже выполняется другое обновление Kaznadzei.'
cd /

shopt -s nullglob
pending=("$deploy_root"/release.*/pending)
shopt -u nullglob
if [[ "$request" == --recover ]]; then
  if (( ${#pending[@]} == 0 )); then printf 'Незавершённых обновлений нет.\n'; exit 0; fi
  (( ${#pending[@]} == 1 )) || fail "Найдено несколько незавершённых операций в $deploy_root."
  recovery_job=${pending[0]%/pending}
  rollback "$recovery_job" || fail "Не удалось вернуть рабочую службу. Проверьте: journalctl -u $SERVICE."
  rm -rf --one-file-system -- "$recovery_job/candidate" "$recovery_job/npm-cache"
  chmod 0700 -- "$recovery_job"
  exit 0
fi
(( ${#pending[@]} == 0 )) || fail 'Найдена незавершённая операция. Запустите скрипт с --recover.'

[[ -d "$app/.git" ]] || fail "Установленный Git-репозиторий не найден: $app."
if mountpoint -q -- "$app"; then fail "Каталог приложения является точкой монтирования: $app."; fi
deploy_device=$(stat -c %d -- "$deploy_root")
[[ "$(stat -c %d -- "$app")" == "$deploy_device" ]] \
  || fail 'Каталоги приложения и обновления должны располагаться на одной файловой системе.'
systemctl is-active --quiet "$SERVICE" || fail "Служба $SERVICE должна работать перед обновлением."

app_user=$(systemctl show --property=User --value "$SERVICE")
builder=${app_user:-root}
if [[ "$(id -u "$builder")" == 0 ]]; then builder=${SUDO_USER:-nobody}; fi
if [[ "$(id -u "$builder")" == 0 ]]; then builder=nobody; fi
installed_commit=$(live_git rev-parse --verify HEAD)
# Старые коммиты содержат диагностические файлы из tmp/, которые удаляются при очистке диска.
state_exclusions=(':(exclude,top)update_kaznadzei_ubuntu.sh' ':(exclude,top)tmp/')
for path in "${STATE[@]}"; do state_exclusions+=(":(exclude,top)$path"); done
check_live_checkout

if [[ "$request" == "$installed_commit" ]]; then
  printf 'Коммит %s уже установлен.\n' "$request"
  exit 0
fi
repo_url=${REPO_URL:-${UPDATE_REPOSITORY_URL:-}}
if [[ -z "$repo_url" ]]; then repo_url=$(live_git remote get-url origin); fi
git check-ref-format --branch "$BRANCH" >/dev/null

check_space 65536 'загрузка исходников'
job=$(mktemp -d -- "$deploy_root/release.$(date -u +%Y%m%dT%H%M%SZ).XXXXXXXX")
candidate="$job/candidate"
npm_cache="$job/npm-cache"
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
chmod 0711 -- "$job"
install -d -o "$builder" -m 0755 -- "$candidate" "$npm_cache"

printf '[1/4] Загружаю ветку %s в отдельный каталог.\n' "$BRANCH"
as_builder env GIT_TERMINAL_PROMPT=0 git clone --single-branch --branch "$BRANCH" -- "$repo_url" "$candidate"
if [[ -z "$request" ]]; then
  revision=$(candidate_git rev-parse --verify HEAD)
  if [[ "$revision" == "$installed_commit" ]]; then
    printf 'Коммит %s уже установлен.\n' "$revision"
    exit 0
  fi
else
  revision=$request
  candidate_git merge-base --is-ancestor "$revision" HEAD || fail "Коммит $revision не найден в ветке $BRANCH."
  candidate_git reset --hard "$revision"
fi
candidate_git merge-base --is-ancestor "$installed_commit" "$revision" \
  || fail 'Выбранный коммит не продолжает историю установленной версии.'
check_space 1048576 'сборка'
[[ -d "$candidate/client" && ! -L "$candidate/client" ]] \
  || fail 'Каталог client должен находиться внутри нового релиза.'
printf 'Собираю коммит %s.\n' "$revision"
as_builder env npm_config_cache="$npm_cache" npm --prefix "$candidate" ci --include=dev --no-audit --no-fund
as_builder env npm_config_cache="$npm_cache" npm --prefix "$candidate/client" ci --include=dev --no-audit --no-fund
as_builder env npm_config_cache="$npm_cache" npm --prefix "$candidate/client" run build
as_builder node --check "$candidate/server.js"
[[ -s "$candidate/client/build/index.html" && -d "$candidate/server" && ! -L "$candidate/server" ]] \
  || fail 'Новый релиз не содержит собранный клиент или серверные файлы.'

# Служба запускает server.js, который раздаёт клиент из client/build.
as_builder rm -rf --one-file-system -- "$candidate/client/node_modules"
# Пользователь сборки не может удалить сам npm-cache из родительского каталога root (0711).
remove_build_directory "$npm_cache"

port=$(detect_port)
wait_until_ready "$port" 2 || fail "Рабочий релиз не прошёл HTTP-проверку на порту $port. Уточните PORT и состояние службы."
plan_snapshot
printf '%s\n' "$port" > "$job/port"
check_live_checkout

printf '[2/4] Останавливаю службу и сохраняю базу, настройки и вложения.\n'
: > "$job/pending"
systemctl stop "$SERVICE"
check_live_checkout
plan_snapshot
node -e 'try {
    const db = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    if (!db || typeof db !== "object" || Array.isArray(db)) process.exitCode = 1;
  } catch { process.exitCode = 1; }' "$app/db.json" \
  || fail 'Файл db.json не прошёл проверку.'
backup="$job/data.tar"
tar -C "$app" -cpf "$backup.partial" --null -T "$job/snapshot-files"
tar -C "$app" -df "$backup.partial"
mv -T -- "$backup.partial" "$backup"

# В Git исторически были файлы из uploads. Данные рабочей установки имеют приоритет.
chmod 0700 -- "$job"
for path in "${STATE[@]}"; do rm -rf --one-file-system -- "$candidate/$path"; done
tar -C "$candidate" --no-overwrite-dir -xpf "$backup"
tar -C "$candidate" -df "$backup"

printf '[3/4] Переключаю рабочий каталог и запускаю новую версию.\n'
mv -T -- "$app" "$job/previous"
mv -T -- "$candidate" "$app"
systemctl start "$SERVICE"

printf '[4/4] Проверяю /healthz и страницу приложения.\n'
if ! wait_until_ready "$port"; then
  journalctl -u "$SERVICE" -n 30 --no-pager >&2 || true
  fail "Новая версия не прошла HTTP-проверку на порту $port."
fi
if ! probe_supply_app "$port"; then
  fail 'Сервер отдаёт страницу или файлы Mini App снабжения, которые не соответствуют новому релизу.'
fi
rm -- "$job/pending"
printf 'Установлен коммит %s.\nРезервная копия: %s\nПредыдущий релиз: %s/previous\n' "$revision" "$backup" "$job"
