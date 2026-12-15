#!/bin/sh
# Produkční přechod na neprivilegovanou roli dk_app (postup ověřený na kopii, docs/bezpecnostni-incident-db-2026-12.md).
# Bez argumentu jen vypíše plán a nic nemění. S `--provest` vytvoří roli a převede vlastnictví v JEDNÉ transakci.
# Heslo se vygeneruje do souboru jen pro root (nikdy se nevypisuje); DATABASE_URL se nastaví postupem s kontrolou otisku.
set -eu
KONT=${KONTEJNER:-detskekrucky-db}; DB=${DB:-postgres}; HESLO=/root/zaloha-detskekrucky/rotace/.heslo-dk-app
[ "${1:-}" = "--provest" ] || { echo "PLÁN: záloha ověřena? -> role dk_app (NOSUPERUSER, bez CREATEDB/CREATEROLE/REPLICATION) -> převod vlastnictví DB, schématu public, tabulek, sekvencí, pohledů a funkcí -> heslo v $HESLO. Spusťte s --provest."; exit 0; }
umask 077; [ -e "$HESLO" ] || openssl rand -hex 24 > "$HESLO"
{ printf "SET log_statement = none;\nBEGIN;\nDO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='dk_app') THEN CREATE ROLE dk_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END \$\$;\n"
  printf "ALTER ROLE dk_app PASSWORD '%s';\n" "$(cat "$HESLO")"
  cat <<SQL
ALTER DATABASE "$DB" OWNER TO dk_app;
ALTER SCHEMA public OWNER TO dk_app;
DO \$\$ DECLARE r record; BEGIN
 FOR r IN SELECT c.oid::regclass AS o, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f') AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid=c.oid AND d.deptype IN ('a','i')) LOOP
  EXECUTE format('ALTER %s %s OWNER TO dk_app', CASE r.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END, r.o);
 END LOOP;
 FOR r IN SELECT p.oid::regprocedure AS o FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' LOOP EXECUTE format('ALTER FUNCTION %s OWNER TO dk_app', r.o); END LOOP;
END \$\$;
COMMIT;
SELECT 'nepřevedeno', count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','S','v') AND pg_get_userbyid(c.relowner)<>'dk_app';
SQL
} | docker exec -i "$KONT" psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -At
echo "Hotovo. Heslo je v $HESLO (nevypsáno). Další krok: sestavit DATABASE_URL pro Render s kontrolou délky a otisku."
