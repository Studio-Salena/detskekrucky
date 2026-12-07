#!/bin/bash
# Kopie sifrovanych zaloh Detskych krucku na Google Drive - VLASTNI skript projektu, nezavisly na
# Rezzumu (dřív to delal jeho zaloha-gdrive.sh; kdyz prestal jit spustit, kopie 4 dny chybely).
#
# Spousti se:
#   - z zaloha.sh hned po ulozeni nove zalohy (selhani nahrani zalohu nerusi),
#   - z vlastniho cronu kazdou hodinu (cron.d/detskekrucky-zalohy-disk) - kdyz nahrani jednou
#     selze, dalsi beh ho dozene. Kopiruje VSECHNY mistni zalohy (server drzi 30 dni), takze
#     chybejici dny se doplni samy; uz nahrane soubory rclone preskoci.
#
# Mazani na Disku: jen po USPESNEM nahrani, jen soubory starsi nez DRZET_DNI (podle data v nazvu)
# a vzdy zustane aspon MIN_PONECHAT nejnovejsich - kdyby zalohy prestaly vznikat, Disk se
# nevyprazdni.
#
# Hlidani: tento skript jen zapisuje log. Chybejici kopii na Disku hlasi e-mailem nezavisla
# kontrola-zaloh.sh (porovnava MD5).
set -uo pipefail
umask 077
ZALOHA_KOREN="${ZALOHA_KOREN:-/root/zaloha-detskekrucky}"
ADRESAR="$ZALOHA_KOREN/zalohy"
STAV_DIR="${STAV_DIR:-$ZALOHA_KOREN/stav}"
DRIVE_CIL="${DRIVE_CIL:-gdrive:Zalohy-server/detskekrucky}"
DRZET_DNI="${DRZET_DNI:-60}"
MIN_PONECHAT="${MIN_PONECHAT:-14}"
RCLONE_TIMEOUT="${RCLONE_TIMEOUT:-600}"
VZOR='detskekrucky-*.sql.gz.aes'

loguj() { echo "$(date '+%Y-%m-%d %H:%M:%S') disk: $*"; }

mkdir -p "$STAV_DIR"
if command -v flock >/dev/null 2>&1; then
  exec 8>"$STAV_DIR/nahrani.lock"
  flock -n 8 || { loguj "nahravani uz bezi"; exit 0; }
fi

ls "$ADRESAR"/$VZOR >/dev/null 2>&1 || { loguj "CHYBA: na serveru neni zadna zaloha k nahrani"; exit 1; }

if ! timeout "$RCLONE_TIMEOUT" rclone copy "$ADRESAR" "$DRIVE_CIL" --include "$VZOR" 2>/dev/null; then
  loguj "CHYBA: nahrani na Google Drive selhalo (zkusi se znovu pri dalsim behu)"
  exit 1
fi

# ── mazani starych kopii na Disku ──
if ! VYPIS=$(timeout "$RCLONE_TIMEOUT" rclone lsf "$DRIVE_CIL" --include "$VZOR" 2>/dev/null); then
  loguj "nahrano; vypis Disku se nepodaril, nic se nemaze"
  exit 0
fi
HRANICE=$(date -d "-$DRZET_DNI days" +%F)
mapfile -t SOUBORY < <(printf '%s\n' "$VYPIS" | grep -E '^detskekrucky-[0-9]{4}-[0-9]{2}-[0-9]{2}\.sql\.gz\.aes$' | sort -r)
SMAZANO=0
for i in "${!SOUBORY[@]}"; do
  [ "$i" -lt "$MIN_PONECHAT" ] && continue
  f="${SOUBORY[$i]}"; d="${f#detskekrucky-}"; d="${d%%.*}"
  if [[ "$d" < "$HRANICE" ]]; then
    timeout "$RCLONE_TIMEOUT" rclone deletefile "$DRIVE_CIL/$f" 2>/dev/null && SMAZANO=$((SMAZANO + 1))
  fi
done
loguj "OK, na Disku ${#SOUBORY[@]} zaloh, smazano starsich nez $DRZET_DNI dni: $SMAZANO"
exit 0
