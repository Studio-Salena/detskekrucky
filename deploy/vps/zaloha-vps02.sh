#!/bin/bash
# Denni sifrovana zaloha databaze na VPS02 (vlastni, nezavisla na web-srv-01) - priprava podle
# docs/stehovani-na-vps.md krok 2.5 ("Zalohovani na novem VPS se zrizuje hned v tomto kroku -
# vlastni cron, vlastni sifrovaci heslo, vlastni kopie mimo server"). Stejny recept jako
# deploy/zalohy/zaloha.sh, jen zdroj je LOKALNI PostgreSQL (apt, ne Docker).
#
# SIFROVANO: pg_dump | gzip | openssl AES-256 (PBKDF2, 600000 iteraci). Nesifrovany soubor
# nikde nevznika. Heslo: $ZALOHA_KOREN/.heslo-sifrovani (jen root, vlastni - NENI stejne jako
# na web-srv-01). Kopie mimo tento server: nahrat-na-disk-vps02.sh (vlastni Drive slozka,
# nesdilena s web-srv-01) - potrebuje rclone remote "gdrive" nastaveny primo na serveru.
#
# DBNAME: behem pripravy/zkousky izolovana kopie (napr. "dk_kopie_20261228"); po kole B
# (krok 2.5/6, ostre prepnuti) nastavit na "dk_app".
#
# Test bez e-mailu: BEZ_EMAILU=1 ./zaloha-vps02.sh
set -Eeuo pipefail
umask 077
ZALOHA_KOREN="${ZALOHA_KOREN:-/root/zaloha-detskekrucky-vps02}"
DBNAME="${DBNAME:-dk_kopie_20261228}"
mkdir -p "$ZALOHA_KOREN"
cd "$ZALOHA_KOREN"
touch .env; source ./.env
source "$(dirname "$0")/upozorneni-vps02.sh"

HESLO="$ZALOHA_KOREN/.heslo-sifrovani"
ADRESAR="$ZALOHA_KOREN/zalohy"
DATUM=$(date +%Y-%m-%d)
SOUBOR="$ADRESAR/detskekrucky-vps02-$DATUM.sql.gz.aes"
DOCASNY="$SOUBOR.tmp"
SIFRA=(-aes-256-cbc -pbkdf2 -iter 600000)
KROK="příprava"

uklid() { rm -f "$DOCASNY"; }
selhani() {
  local kod=$?
  trap - ERR
  uklid
  echo "$(date '+%Y-%m-%d %H:%M:%S') CHYBA: zaloha $DATUM se nevytvorila (krok: $KROK, kod $kod)" >&2
  upozornit zaloha_vps02 chyba "denní záloha na VPS02 se nevytvořila" \
    "Denní záloha databáze VPS02 ($DATUM) se nevytvořila. Krok: $KROK (kód $kod)."
  exit 1
}
trap selhani ERR
trap uklid EXIT
mkdir -p "$ADRESAR"

KROK="kontrola hesla k šifrování"
[ -s "$HESLO" ] || false

KROK="vytvoření a zašifrování zálohy (pg_dump | gzip | openssl)"
sudo -u postgres pg_dump "$DBNAME" | gzip | openssl enc "${SIFRA[@]}" -salt -pass file:"$HESLO" -out "$DOCASNY"

KROK="kontrola dešifrování a úplnosti zálohy"
openssl enc -d "${SIFRA[@]}" -in "$DOCASNY" -pass file:"$HESLO" | gunzip | tail -c 300 | grep -q 'PostgreSQL database dump complete'

KROK="uložení zálohy"
mv "$DOCASNY" "$SOUBOR"
chmod 600 "$SOUBOR"
VELIKOST_KB=$(( $(stat -c%s "$SOUBOR") / 1024 ))
echo "$(date '+%Y-%m-%d %H:%M:%S') OK: $(basename "$SOUBOR") (${VELIKOST_KB} kB, DB=$DBNAME)"

KROK="mazání záloh starších 30 dní"
find "$ADRESAR" -name 'detskekrucky-vps02-*.sql.gz.aes' -mtime +30 -delete
trap - ERR
upozornit zaloha_vps02 ok "denní záloha na VPS02" "Denní záloha databáze VPS02 ($DATUM, ${VELIKOST_KB} kB) proběhla v pořádku."

# Kopie mimo server (vlastni skript, vlastni slozka na Disku). Selhani zalohu nerusi -
# hodinovy cron nahrani zopakuje; upozorneni na selhani resi samo nahrat-na-disk-vps02.sh.
if [ -x "$(dirname "$0")/nahrat-na-disk-vps02.sh" ]; then
  "$(dirname "$0")/nahrat-na-disk-vps02.sh" || echo "$(date '+%Y-%m-%d %H:%M:%S') kopie na Google Drive se zatim nepodarila, zkusi se znovu za hodinu"
fi

echo "Hotovo."
