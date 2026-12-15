#!/bin/sh
# Nový certifikát PostgreSQL s adresou serveru v subjectAltName (pro ověřování v aplikaci, lib/dbSsl.js).
# Bez --instalovat jen vytvoří nový certifikát v adresáři $OUT a vypíše otisk; produkční certifikát NEMĚNÍ.
# S --instalovat zálohuje starý pár, nahradí server.crt/key na hostiteli a načte konfiguraci (pg_reload_conf, bez restartu).
# Postup obnovy bez výpadku: Render DATABASE_CA = starý + nový certifikát (PEM za sebou) -> --instalovat -> po ověření starý odebrat.
set -eu
KONT=${KONTEJNER:-detskekrucky-db}; ADRESA=${1:?použití: tls-obnova.sh <IP serveru> [--instalovat]}; OUT=/root/zaloha-detskekrucky/rotace/tls-$(date -u +%Y%m%d)
umask 077; mkdir -p "$OUT"
openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj "/CN=$ADRESA" -addext "subjectAltName=IP:$ADRESA" -keyout "$OUT/server.key" -out "$OUT/server.crt" 2>/dev/null
echo "Nový certifikát: $OUT/server.crt"; openssl x509 -in "$OUT/server.crt" -noout -enddate -fingerprint -sha256 -ext subjectAltName
[ "${2:-}" = "--instalovat" ] || { echo "Nainstalováno NEBYLO. Veřejný certifikát (DATABASE_CA) lze zkopírovat z $OUT/server.crt."; exit 0; }
# Soubory jsou bind-mounty z hostitele (/opt/detskekrucky-db/certs): přepis uvnitř kontejneru selže (device busy),
# proto se zapisuje na hostiteli PŘES STEJNÝ INODE (cat >), nikdy mv. Oprávnění zůstávají (644/600, 999:999).
H=${CERTY_HOST:-/opt/detskekrucky-db/certs}
[ "$(openssl x509 -in "$OUT/server.crt" -noout -pubkey | md5sum)" = "$(openssl pkey -in "$OUT/server.key" -pubout | md5sum)" ] || { echo "Certifikát a klíč nesedí"; exit 1; }
cp -p "$H/server.crt" "$H/server.crt.puvodni"; cp -p "$H/server.key" "$H/server.key.puvodni"
cat "$OUT/server.crt" > "$H/server.crt"; cat "$OUT/server.key" > "$H/server.key"
docker exec "$KONT" psql -U postgres -Atc "select pg_reload_conf()"
echo "Používaný certifikát:"; echo | openssl s_client -connect "$ADRESA:5432" -starttls postgres 2>/dev/null | openssl x509 -noout -fingerprint -sha256
echo "Návrat: cat *.puvodni zpět do server.crt/key (stejný inode) a pg_reload_conf()."
