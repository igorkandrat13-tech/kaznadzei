#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

usage() {
  cat <<'EOF'
Расширение корневой файловой системы Ubuntu (LVM, ext4 или XFS).
  sudo bash expand_kaznadzei_disk.sh --check   # проверка, режим по умолчанию
  sudo bash expand_kaznadzei_disk.sh --apply   # применить расширение

Увеличьте существующий диск в гипервизоре и убедитесь через lsblk,
что Ubuntu видит новый размер диска. Нужен один раздел LVM на этом диске.
Скрипт расширяет этот раздел и использует весь свободный резерв его группы LVM для /.
EOF
}

fail() {
  printf 'Ошибка: %s\n' "$*" >&2
  exit 1
}

read_partition_table() {
  local geometry extra
  geometry=$(partx --raw --noheadings --nr "$partition" --output START,SECTORS "$disk") \
    || fail "Не удалось прочитать таблицу разделов $disk."
  read -r table_start table_sectors extra <<< "$geometry"
  [[ "$table_start" == "$kernel_start" && "$table_sectors" =~ ^[1-9][0-9]*$ && -z "$extra" ]] \
    || fail "Начало $pv в таблице не совпадает с данными ядра или геометрия некорректна."
}

free_extents() {
  local count
  count=$(vgs --noheadings --options vg_free_count "$vg") || fail "Не удалось прочитать группу $vg."
  read -r count <<< "$count"
  [[ "$count" =~ ^[0-9]+$ ]] || fail "Не удалось определить свободное место в группе $vg."
  printf '%s\n' "$count"
}

mode=${1:---check}
if (( $# > 1 )); then usage >&2; exit 2; fi
case "$mode" in
  --help|-h) usage; exit 0 ;;
  --check|--apply) ;;
  *) usage >&2; exit 2 ;;
esac
(( EUID == 0 )) || fail 'Запустите скрипт через sudo.'
for tool in findmnt lsblk blockdev partx flock lvs pvs vgs pvresize lvextend; do
  command -v "$tool" >/dev/null || fail "Не найдена команда $tool. Проверьте пакеты lvm2 и util-linux."
done
command -v growpart >/dev/null || fail 'Установите growpart: sudo apt-get install cloud-guest-utils.'

if [[ "$mode" == --apply ]]; then
  exec 9>/run/lock/kaznadzei-disk-expand.lock
  flock -n 9 || fail 'Уже запущено другое расширение диска.'
fi

root_mount=$(findmnt --noheadings --raw --output SOURCE,FSTYPE,OPTIONS --mountpoint /) \
  || fail 'Не удалось определить устройство для /.'
read -r root_lv filesystem mount_options <<< "$root_mount"
[[ "$root_lv" == /dev/* && ",$mount_options," == *,rw,* ]] \
  || fail 'Для расширения требуется локальный корневой том, смонтированный для записи.'
case "$filesystem" in
  ext4) resize_fs=(resize2fs "$root_lv") ;;
  xfs) resize_fs=(xfs_growfs -d /) ;;
  *) fail "Корневая файловая система $filesystem не поддерживается (нужна ext4 или XFS)." ;;
esac
command -v "${resize_fs[0]}" >/dev/null || fail "Не найдена команда ${resize_fs[0]}."

segments=$(lvs --segments --noheadings --options vg_name,segtype "$root_lv") \
  || fail "$root_lv не распознан как логический том LVM."
vg=''
while read -r segment_vg segment_type; do
  [[ -n "$segment_vg" && "$segment_type" == linear && ( -z "$vg" || "$vg" == "$segment_vg" ) ]] \
    || fail 'Для расширения требуется обычный линейный корневой том LVM.'
  vg=$segment_vg
done <<< "$segments"

pv_rows=$(pvs --noheadings --options pv_name --select "vg_name=$vg") \
  || fail "Не удалось прочитать список физических томов $vg."
mapfile -t pvs_in_vg <<< "$pv_rows"
(( ${#pvs_in_vg[@]} == 1 )) || fail "В группе $vg нужен один физический том LVM."
read -r pv <<< "${pvs_in_vg[0]}"
[[ "$pv" == /dev/* ]] || fail "Не удалось определить физический том группы $vg."
pv=$(readlink -f -- "$pv")
pv_layout=$(lsblk --nodeps --noheadings --raw --output TYPE,PKNAME "$pv")
read -r pv_type disk_name <<< "$pv_layout"
[[ "$pv_type" == part && -n "$disk_name" ]] || fail "Том $pv должен быть обычным разделом диска."
disk="/dev/$disk_name"
[[ "$(lsblk --nodeps --noheadings --raw --output TYPE "$disk")" == disk ]] \
  || fail "Устройство $disk не распознано как диск."
sys_partition="/sys/class/block/${pv##*/}"
partition=$(cat "$sys_partition/partition")
kernel_start=$(cat "$sys_partition/start")
[[ "$partition" =~ ^[1-9][0-9]*$ && "$kernel_start" =~ ^[0-9]+$ ]] \
  || fail "Не удалось определить номер раздела или начало $pv."
read_partition_table
kernel_sectors=$(blockdev --getsz "$pv")
(( kernel_sectors <= table_sectors )) || fail "Размер $pv в ядре больше размера в таблице разделов."

printf 'Корень: %s (%s), группа LVM: %s, раздел: %s, диск: %s\n' "$root_lv" "$filesystem" "$vg" "$pv" "$disk"
lsblk --output NAME,TYPE,SIZE,FSTYPE,MOUNTPOINT "$disk"
df -h /
vg_free=$(free_extents)
printf 'Свободных экстентов в группе LVM до расширения: %s\n' "$vg_free"

grow_status=0
plan=$(growpart --dry-run "$disk" "$partition" 2>&1) || grow_status=$?
case "$grow_status" in
  0) printf 'Раздел %s можно расширить.\n%s\n' "$pv" "$plan" ;;
  1)
    [[ "$plan" == *NOCHANGE* ]] || fail "Проверка growpart завершилась ошибкой: $plan"
    printf 'Перед следующим разделом или концом диска сейчас нет места для роста %s.\n' "$pv"
    ;;
  *) fail "Проверка growpart завершилась ошибкой: $plan" ;;
esac

if [[ "$mode" == --check ]]; then
  printf 'Проверка завершена. Для применения запустите скрипт с --apply.\n'
  exit 0
fi

fs_size_before=$(df -B1 --output=size / | awk 'END { print $1 }')
if (( grow_status == 0 )); then
  growpart "$disk" "$partition" || fail "Не удалось расширить $pv. Проверьте вывод growpart и повторите проверку."
  read_partition_table
fi

if (( $(blockdev --getsz "$pv") < table_sectors )); then
  partx --update --nr "$partition" "$disk" || true
fi
[[ "$(blockdev --getsz "$pv")" == "$table_sectors" ]] \
  || fail "Ядро не видит текущий размер $pv. Перезагрузите Ubuntu и повторите запуск с --apply."
pv_size=$(pvs --noheadings --options pv_size --units s --nosuffix "$pv")
read -r pv_size <<< "$pv_size"
[[ "$pv_size" =~ ^[0-9]+$ ]] && (( pv_size <= table_sectors )) \
  || fail "Размер раздела $pv меньше размера физического тома LVM или его не удалось проверить."

pvresize "$pv" || fail "Не удалось обновить размер $pv в LVM."
vg_free=$(free_extents)
if (( vg_free > 0 )); then
  lvextend --extents +100%FREE "$root_lv" || fail "Не удалось расширить $root_lv."
fi

# Отдельный шаг позволяет повторить рост файловой системы после прерванного запуска.
"${resize_fs[@]}" || fail 'Не удалось расширить файловую систему. Проверьте вывод и повторите запуск с --apply.'
fs_size_after=$(df -B1 --output=size / | awk 'END { print $1 }')
if (( fs_size_after > fs_size_before )); then
  printf 'Корневая файловая система расширена.\n'
else
  printf 'Размер / остался прежним. Если вы только что увеличили диск, сверьте его размер в lsblk и в гипервизоре.\n'
fi
df -h /
