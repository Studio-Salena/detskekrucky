# Incident: odhalené heslo produkční databáze (15. 12. 2026)

Žádné tajné údaje (hesla, URL) se do tohoto dokumentu nezapisují.

## Co se stalo
Heslo role `postgres` (kontejner `detskekrucky-db`, VPS web-srv-01) se objevilo na snímku obrazovky.
Port 5432 byl veřejně dostupný; v logu je dlouhodobý brute-force (od 29. 7. 2026, ~13 000 neúspěšných
přihlášení jako `postgres`, tisíce dalších za `admin`, `root`, `test`). Podezřelé příkazy (COPY PROGRAM,
CREATE ROLE/EXTENSION, lo_import…), nové role, rozšíření a velké objekty nalezeny nebyly.
Do 15. 12. bylo `log_connections` vypnuté, proto úspěšný cizí přístup nejde ani prokázat, ani vyloučit.

## Provedeno
1. Šifrovaná záloha před zásahem (AES-256, kopie na serveru ve složce `rotace/` a v EFS složce
   `Zalohy\detskekrucky`), obnova ověřena v izolovaném kontejneru bez sítě, počty řádků shodné.
2. Port 5432 omezen v řetězci `DOCKER-USER` na odchozí adresy Renderu (74.220.51.0/24, 74.220.59.0/24)
   a sítě Dockeru. Trvalost: `dk-db-firewall.service`; návrat: `/usr/local/sbin/dk-db-firewall.sh odstranit`.
3. Heslo rotováno (generováno na VPS, mimo chat a historii; do Renderu přes schránku; kontrola délky
   a otisku v Render Shellu). Staré heslo je neplatné a nikdy se nevrací.
4. Log databáze uložen (`rotace/logy-db-*.log.gz`); zapnuto `log_connections` a `log_disconnections`.
5. Funkce schématu `public` (11) porovnány s kódem: všechny jsou z aplikace (`lib/evidencePlateb.js`,
   `lib/eetUdalosti.js`, `lib/vystaveniFaktury.js`, `lib/cenyHistorie.js`).
6. SSH: přihlášení jen klíčem, všechny zdroje (4 IP) používají jediný autorizovaný klíč, shodný
   s klíčem majitelky. Dvě IP s několika přihlášeními čekají na potvrzení.

## Otevřeno
- Neprivilegovaná role `dk_app`: na kopii ověřena (migrace, zálohy, oprávnění), na produkci se zatím nepřevádí.
  Postup: ověřená kopie → role + převod vlastnictví → nové heslo (stejný postup s kontrolou otisku) → přepnutí
  `DATABASE_URL`. Návrat: role `postgres` s NOVÝM heslem, nikdy s kompromitovaným.
- TLS: certifikát je samopodepsaný (CN = IP, bez SAN), aplikace ověřování vypíná. Příprava: připnout
  otisk certifikátu v `db/pool.js` (`checkServerIdentity`) nebo vystavit certifikát s IP v SAN.
- IPv6: port 5432 se na IPv6 nepovoluje (INPUT DROP), zvenčí neověřeno.
- Aplikace dál běží pod superuživatelem, dokud se nepřevede na `dk_app`.

## Závislosti (ověřeno 15. 12. 2026, jen čtení)
- **GitHub:** workflow `vps-web.yml` / `vps-backend.yml` používají vlastní účet `dk-nasazeni` a klíč `VPS_SSH_KLIC` (ne root klíč).
  Bez tajných údajů `VPS_*` nic nedělají; účet `dk-nasazeni` na VPS zatím neexistuje. Rotace root klíče je neovlivní.
- **Zálohy:** cron běží pod rootem lokálně (`docker exec`, `rclone`), na SSH ani heslu DB nezávisí. Role `dk_app` je nemění.
- **REZZUM:** vlastní kontejner `rezzum-db` (127.0.0.1:5433), vlastní role a cron (`rezzum-zaloha`, `zaloha-gdrive`).
  Sdílí s námi jen server (a root SSH). Před odebráním starého SSH klíče ověřit, že jej Rezzum nebo jiná automatizace
  nepoužívá – v `authorized_keys` je jediný klíč a všechny 4 zdroje přihlášení ho sdílejí (zdroj s ~5 400 přihlášeními
  je nejspíš automatizace).
- `PasswordAuthentication no`, `PermitRootLogin yes` (jen klíč).

## Plán: rotace SSH klíče bez ztráty přístupu
1. Ověřit, kdo používá stávající klíč (zdroje 193.179.120.228 a 109.81.117.193, případně Rezzum/CI) a komu vydat vlastní klíč.
2. Lokálně `ssh-keygen -t ed25519 -a 100` (s passphrase), veřejnou část PŘIDAT do `authorized_keys` (starý klíč zatím zůstává).
3. Ve DRUHÉ relaci ověřit přihlášení novým klíčem, původní relaci nechat otevřenou.
4. Přepnout `IdentityFile`, ověřit zálohy a nasazení, potom starý klíč z `authorized_keys` odstranit a smazat starý soukromý klíč.
5. Další krok (samostatný): účet s `sudo` a `PermitRootLogin prohibit-password` → `no` až po ověření všech automatizací.
Návrat: dokud je starý klíč v `authorized_keys`, přístup nehrozí ztrátou; zrušení klíče až po ověření.

## Plán: produkční přechod na dk_app (postup ověřen na kopii)
1. Čerstvá záloha + SHA-256, ověřená obnova. 2. `CREATE ROLE dk_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`
s novým heslem (generováno na VPS, kontrola délky/otisku v Render Shellu). 3. V jedné transakci převést vlastnictví databáze,
schématu `public`, tabulek, sekvencí, pohledů a funkcí na `dk_app` (skript z ověření na kopii). 4. Nasadit `DATABASE_URL` s `dk_app`.
5. Kontrola: e-shop, admin, Kontrola plateb, záloha. Zálohy dál jako `postgres` přes `docker exec`.
Návrat: `DATABASE_URL` zpět na `postgres` s NOVÝM heslem (vlastnictví objektů zpět není nutné – superuživatel je obslouží).

## Plán: ověřování TLS a obnova certifikátu
Stávající certifikát je samopodepsaný, CN = IP, bez SAN, platí do 2036. Nový: stejný typ s IP v `subjectAltName`, platnost ≤ 1 rok,
soukromý klíč zůstává jen v kontejneru. Aplikace: `ssl: { ca: <certifikát z env DATABASE_CA>, rejectUnauthorized: true }`
(`db/pool.js`, bez fallbacku na vypnuté ověřování). Obnova bez výpadku: DATABASE_CA obsahuje starý i nový certifikát,
po nasazení se na serveru vymění `server.crt/key` a `pg_reload_conf()` (bez restartu); starý certifikát se z env odebere po ověření.
Kontrola datumu vypršení v dohledu záloh.

## Připravené podklady (nic z toho není spuštěné na produkci)
- `deploy/bezpecnost/ssh-rotace.ps1` – nový klíč se jen PŘIDÁ, starý zůstává; odebrání starého je samostatný krok.
- `deploy/bezpecnost/dk-app-prevod.sh` – bez `--provest` jen plán; s ním role + převod vlastnictví v jedné transakci.
- `deploy/bezpecnost/tls-obnova.sh <IP>` – vytvoří certifikát s SAN, bez `--instalovat` produkci nemění.
- `lib/dbSsl.js` + `db/pool.js` – s `DATABASE_CA` se certifikát ověřuje, bez ní zůstává dosavadní chování; test `test/db-ssl.test.js`.
Pořadí: záloha → `dk_app` → TLS (nasadit kód bez DATABASE_CA → `tls-obnova.sh <IP> --instalovat` → teprve poté nastavit DATABASE_CA; starý certifikát nemá SAN, ověřování s ním neprojde; při příští obnově DATABASE_CA obsahuje starý i nový certifikát) → SSH (odebrání starého klíče naposled).
