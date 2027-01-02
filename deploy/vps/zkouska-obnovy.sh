#!/bin/bash
# Izolovaná ZKUŠEBNÍ obnova produkční DB (docs/stehovani-na-vps.md, krok 2.5, Kolo A).
# Obnoví zálohu (pg_dump --format=custom) do SAMOSTATNÉ databáze na tomto VPS pod jiným
# jménem - NIKDY do dk_app (ostrá databáze) a nikdy nepřipojuje nic mimo tento stroj.
# Běh je opakovatelný: cílovou databázi při každém spuštění smaže a založí znovu.
#
# Použití: zkouska-obnovy.sh <záloha.dump> [cílová_db=dk_zkouska]
set -euo pipefail

ZALOHA="${1:?Zadejte cestu k záloze (pg_dump --format=custom)}"
CIL="${2:-dk_zkouska}"

[ -f "$ZALOHA" ] || { echo "✖ Záloha nenalezena: $ZALOHA" >&2; exit 1; }
# Pojistka proti překlepu: cíl smí být jen jméno s "zkouska"/"test"/"kopie", nikdy "dk_app"
# ani prázdné - obnova VŽDY maže cílovou databázi, omyl by tu mohl smazat ostrá data.
if [[ ! "$CIL" =~ ^[a-zA-Z0-9_]+$ ]] || [[ ! "$CIL" =~ (zkouska|test|kopie) ]]; then
  echo "✖ Cílová databáze „$CIL“ musí mít ve jméně zkouska/test/kopie - bezpečnostní pojistka proti smazání ostré DB." >&2
  exit 1
fi
if [ "$CIL" = "dk_app" ]; then echo "✖ Cíl nesmí být dk_app." >&2; exit 1; fi

echo "== Kontrolní součet zálohy =="
sha256sum "$ZALOHA"

echo "== Čitelnost a úplnost archivu (pg_restore --list) =="
pg_restore --list "$ZALOHA" > /tmp/zkouska-obnovy.list
pocet_objektu=$(wc -l < /tmp/zkouska-obnovy.list)
echo "objektů v archivu: $pocet_objektu"
[ "$pocet_objektu" -gt 0 ] || { echo "✖ Archiv je prázdný nebo nečitelný." >&2; exit 1; }

echo "== Obnova do izolované DB „$CIL“ (smazat a založit znovu) =="
sudo -u postgres dropdb --if-exists "$CIL"
sudo -u postgres createdb "$CIL"
sudo -u postgres pg_restore --no-owner --no-privileges -d "$CIL" "$ZALOHA" 2>&1 | tail -20 || true

echo "== Počty řádků po obnově (všechny tabulky) =="
sudo -u postgres psql -d "$CIL" -Atc "
  select schemaname || '.' || relname, n_live_tup
  from pg_stat_user_tables order by 1;" | tee /tmp/zkouska-obnovy.pocty
echo
echo "Zapsáno: /tmp/zkouska-obnovy.list (obsah archivu), /tmp/zkouska-obnovy.pocty (počty řádků)."
echo "Porovnejte ručně se zdrojem (information_schema.tables na web-srv-01) - stejná"
echo "důkladnost jako krok 2.5: počty VŠECH tabulek, ne jen vybraných."
echo "Databáze „$CIL“ zůstává - backend proti ní jde pustit k ruční zkoušce (krok 5)."
