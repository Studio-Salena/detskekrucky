#!/bin/sh
# Nový certifikát PostgreSQL s adresou serveru v subjectAltName (pro ověřování v aplikaci, lib/dbSsl.js).
# Bez --instalovat jen vytvoří nový certifikát v adresáři $OUT a vypíše otisk; produkční certifikát NEMĚNÍ.
# S --instalovat zálohuje starý pár, nahradí server.crt/key v kontejneru a načte konfiguraci (pg_reload_conf, bez restartu).
# Postup obnovy bez výpadku: Render DATABASE_CA = starý + nový certifikát (PEM za sebou) -> --instalovat -> po ověření starý odebrat.
set -eu
KONT=${KONTEJNER:-detskekrucky-db}; ADRESA=${1:?použití: tls-obnova.sh <IP serveru> [--instalovat]}; OUT=/root/zaloha-detskekrucky/rotace/tls-$(date -u +%Y%m%d)
umask 077; mkdir -p "$OUT"
openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj "/CN=$ADRESA" -addext "subjectAltName=IP:$ADRESA" -keyout "$OUT/server.key" -out "$OUT/server.crt" 2>/dev/null
echo "Nový certifikát: $OUT/server.crt"; openssl x509 -in "$OUT/server.crt" -noout -enddate -fingerprint -sha256 -ext subjectAltName
[ "${2:-}" = "--instalovat" ] || { echo "Nainstalováno NEBYLO. Veřejný certifikát (DATABASE_CA) lze zkopírovat z $OUT/server.crt."; exit 0; }
CESTA=$(docker exec "$KONT" psql -U postgres -Atc "show ssl_cert_file"); KLIC=$(docker exec "$KONT" psql -U postgres -Atc "show ssl_key_file")
docker exec "$KONT" sh -c "cp $CESTA $CESTA.puvodni && cp $KLIC $KLIC.puvodni"
docker cp "$OUT/server.crt" "$KONT:$CESTA"; docker cp "$OUT/server.key" "$KONT:$KLIC"
docker exec -u root "$KONT" sh -c "chown postgres:postgres $CESTA $KLIC && chmod 600 $KLIC"
docker exec "$KONT" psql -U postgres -Atc "select pg_reload_conf()"
echo "Návrat: zkopírovat *.puvodni zpět a pg_reload_conf()."
