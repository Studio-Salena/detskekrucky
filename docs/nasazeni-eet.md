# Nasazení EET – podmínky a návrat

Nasazují se dvě věci, **každá zvlášť a na samostatný pokyn**:

- **A – aplikace s vypnutým EET.** Nový kód běží, EET tabulky se založí prázdné, nic se neeviduje
  ani neodesílá. Bez rizika pro evidenci tržeb.
- **B – zapnutí produkční evidence.** Pozdější krok jen přes proměnné na serveru, nové nasazení
  kódu není potřeba. Od zapnutí platí zákonná povinnost evidovat, takže návrat je omezený (níže).

**Aktualizace 24. 11. 2026: fáze A je NASAZENÁ** (18. 11. 2026 21:50 UTC, `98593ee` → `abae13c`, migrace OK, EET tabulky prázdné, Kontrola plateb 0 rozdílů). Text níže popisuje stav před nasazením a zůstává jako záznam.

Stav k 18. 11. 2026: nic z toho neproběhlo. **Ověření migrace na skutečné kopii produkce
PROŠLO** (záloha 18. 11. 2026 12:44 UTC, výsledek níže a v `docs/postup-overeni-migrace.md`).

**V produkci běží `98593ee`** (`origin/main`), tedy verze ještě **před krokem 2**: bez evidence
plateb, bez atomického prodeje v pokladně a bez EET. Nasazení přinese 9 commitů (kroky 2, 3, 3b).
**Návrat na `98593ee` po prvním zápisu nové verze se NEPROVÁDÍ** (oddíl A3). Při problému se
zastaví dotčené operace a opraví se nová verze.

---

## A. Nasazení aplikace s vypnutým EET

### A1. Podmínky (všechny musí platit)
1. `node --test` zelené (s `TEST_PG_URL`) a prohlížečové testy `node prohlizec-testy/spustit.js` zelené.
2. Ověření migrace na kopii produkce PROŠLO – **splněno 18. 11. 2026**. Pokud mezi ověřením a
   nasazením přibude nový kód, ověření se opakuje.
3. Těsně před nasazením nová záloha produkce (`pg_dump`, `docs/postup-overeni-migrace.md`, krok 1).
   Uložit její SHA-256 a čas. **Tato záloha se po nasazení NEMAŽE**: uchovat ji šifrovaně mimo
   repozitář a mimo vývojový počítač aspoň na dvou místech, nejméně do další ověřené zálohy po
   uzavření měsíce. Samotný otisk (SHA-256) databázi neobnoví – jen ověří, že soubor zálohy
   je ten pravý. Záloha z ověření 18. 11. 2026 posloužila jen k ověření obnovy a je smazaná.
4. Na Renderu **není** nastavené `EET_PROSTREDI` ani `EET_PRODUKCE_*`.
5. Nasazení mimo otevírací dobu prodejny. Po nasazení v prodejně Ctrl+F5: staré okno pokladny
   nový server odmítne („obnovte stránku“) a nic nezapíše.
6. Pokyn „nasaď“.

### A2. Kontrola po nasazení
- Účetnictví → EET: „EET je vypnuté“, 0 událostí.
- Účetnictví → 🔎 Kontrola plateb: v rozsahu 0 rozdílů. Účetní součty se rovnají hodnotám
  z ověření (e-shop 1179, prodejna 382 650, vratky 3647 Kč – stav k 18. 11. 2026, mezitím přibudou
  nové prodeje).
- Zkušební prodej v pokladně: uloží se a v odpovědi není údaj `eet`.
- Log Renderu: žádné „EET fronta“ ani „EET dohled“.

### A3. Návrat – proč se neprovádí a co místo něj

Ověřeno 18. 11. 2026 na klonu kopie produkce (migrované kódem `ae46cf3`). Postup:
1. Nový kód s vypnutým EET zapsal prodej, prodej poukazu, čerpání, doplatek, vratku, poukaz
   z e-shopu (čekající i zaplacený), volnou platbu a platbu osobního odběru.
2. Nad touto databází se spustila stará verze `98593ee` (síť zablokovaná) a provedla vlastní
   prodej, čerpání poukazu, vratku a smazání účtenky.
3. Nový kód se znovu nasadil a vše se zkontrolovalo.

| Co | Výsledek |
|---|---|
| Stará verze nastartuje nad novým schématem | ✔ bez chyb migrací |
| Stará verze čte nové řádky (účtenky, poukazy, vratky) a prodává | ✔ |
| Poukaz „čeká na platbu“ ve staré verzi | ⚠ při ověření se ukáže jako platný (500 Kč), použít ho ale stará pokladna ani e-shop nedovolí (`stav ≠ aktivni`) |
| Prodej / vratka staré verze | ⚠ doklad **bez záznamu v evidenci plateb**; vratku vestavěná Kontrola plateb **nezachytí** |
| Čerpání poukazu starou verzí | ✖ zůstatek poukazu ≠ kredit v evidenci (300 × 500 Kč) |
| Smazání účtenky nového kódu starou verzí | ✖ pohyb kreditu zůstane bez dokladu; Kontrola plateb to **nezachytí** |
| Nový kód po zpětném nasazení nad takovým poukazem | ✖ poukaz je „použitý“ se zůstatkem 0, ale **vrácení peněz za poukaz vyplatilo 200 Kč** podle zbylého kreditu. **Opraveno**: vrácení peněz je jen odstoupení od nákupu nepoužitého poukazu v e-shopu a před výplatou se ověřuje soulad zůstatku, vkladů, úhrady a dřívějších vrácení (`lib/souladPoukazu.js`, test `test/vraceni-poukazu-postgres.test.js`) |
| Produkční konfigurace EET ve staré verzi | stará verze kód EET vůbec nemá – `EET_*` ignoruje, události nezakládá, frontu neodesílá |

**Závěr: bezpečný návrat kódu po prvním zápisu nové verze NELZE doložit, proto se
`98593ee` nad databází, do které nová verze už zapsala, NEPROVOZUJE – ani nouzově.**
Návrat kódu připadá v úvahu jen tehdy, když nová verze ještě nic nezapsala (např. selže hned
start), tedy když tento dotaz vrátí 0:

```sql
SELECT (SELECT COUNT(*) FROM platby) + (SELECT COUNT(*) FROM kredit_pohyby) + (SELECT COUNT(*) FROM prodejna_klice)
     + (SELECT COUNT(*) FROM darkove_poukazy WHERE stav = 'ceka_na_platbu') AS zapsano_novou_verzi;
```

**Postup při problému po nasazení (jediný postup po prvním zápisu):**
1. **Zastavit prodej, kterého se problém týká.** V prodejně přestat používat administraci a
   účtovat na papírové účtenky s číslem, časem, položkami a způsobem platby (EET je vypnuté,
   ruční doklad je přípustný). Do opravy se neprodávají ani neuplatňují dárkové poukazy
   a nevracejí peníze za poukazy. Když se problém týká e-shopu, pozastavit službu na Renderu
   (Suspend) – statický web na GitHub Pages zůstane.
2. Zjistit rozsah: 🔎 Kontrola plateb, na čerstvé kopii `node scripts/overeni-migrace.js`
   (postup v `docs/postup-overeni-migrace.md`) a kontrolní dotazy `scripts/sladeni-po-navratu.sql`
   (jen čtou; najdou doklady bez evidence a nesoulad poukazů, ať vznikl jakkoli).
3. **Oprava vpřed:** opravný commit na novou verzi, testy, ověření na kopii, pokyn „nasaď“.
4. Papírové doklady zadat do opravené verze (běžný prodej / vratka), sklad podle nich zkontrolovat.

**Nouzový návrat na `98593ee` se neprovádí.** Tato verze nezná evidenci plateb ani kredit
poukazů: její prodeje, vratky, čerpání a mazání účtenek by vytvořily doklady bez evidence a
nesoulad poukazů, který se nedá spolehlivě sladit (ověřeno, viz tabulka). Když nová verze
nejde provozovat vůbec, zůstává prodejna na papírových dokladech a e-shop pozastavený, dokud
se nenasadí oprava. Návrat kódu by navíc nic neopravil: data zůstávají (nové tabulky, platby,
kredit, události ani potvrzení se nemažou).

### A4. Obnova zálohy databáze
**Export tabulek EET sám nestačí.** Obnova zálohy vrátí celou databázi do stavu v okamžiku zálohy.
Tím se ztratí všechny novější prodeje, vratky, výměny, objednávky, platby, pohyby kreditu,
poukazy, pohyby skladu, faktury, rezervace i události a potvrzení EET. Obnova je proto jen
poslední možnost při poškození dat:
1. zastavit všechny zápisy (Render Suspend, prodejna na papírových dokladech),
2. **před obnovou zálohovat aktuální stav** (`pg_dump`) – nic se nesmí přepsat bez zálohy,
3. obnovit do **nové** databáze, ne přes produkční,
4. porovnat obě databáze a **zachovat a sladit všechny operace novější než obnovená záloha** –
   obchodní (prodeje, vratky, výměny, objednávky, poukazy), finanční (platby, kredit, faktury,
   dobírky) i skladové (sklad, pohyby skladu) – a teprve potom přepnout `DATABASE_URL`,
5. sklad fyzicky zkontrolovat proti výsledku.

## B. Zapnutí produkční evidence (později, samostatné rozhodnutí)

### Podmínky
1. Uzavřená rozhodnutí z `docs/eet-rozhodnuti.md`, minimálně body 1–3 (darovaný a nedoložený
   kredit, klasifikace poukazů). Pravidla v kódu upravená, otestovaná a nasazená fází A.
2. **Produkční identita:**
   - EIČ,
   - číslo evidenční jednotky z DIS+,
   - označení pokladny (1–20 znaků, unikátní v jednotce).
3. **Produkční pokladní certifikát** z CA EET (DIS+ → MOJE daně). PKCS#12 převést na PEM mimo
   repozitář (stejně jako `scripts/eet-playground-certifikaty.js`: `openssl pkcs12 -clcerts -nokeys`
   / `-nocerts -nodes`, případně `-legacy`). Na Render nahrát jako **Secret Files**
   (`/etc/secrets/eet-cert.pem`, `/etc/secrets/eet-klic.pem`). Nikdy do gitu, do proměnné
   s obsahem klíče ani do logu.
4. **Dohled:** `EET_DOHLED_EMAIL` = adresa majitelky. Bez ní jdou upozornění jen do logu serveru,
   kde je nikdo neuvidí.
5. Render nesmí uspávat instanci (placený plán, „always on“). Fronta i dohled běží v serveru.
   První odeslání je přímo v požadavku pokladny, opakování po výpadku ale potřebuje běžící server.
6. Na produkční databázi nikdy nespouštět Playground. Testovací události by se sice nikdy
   neodeslaly do produkce (oddělená prostředí), ale zbytečně by zůstaly v evidenci. Playground
   jen lokálně (`scripts/eet-playground.js`).

### Proměnné na Renderu (najednou, pak restart)
| Proměnná | Hodnota |
|---|---|
| `EET_PROSTREDI` | `produkce` |
| `EET_PRODUKCE_POVOLENA` | `ano` (přesně; jiná hodnota = EET zůstane vypnuté) |
| `EET_PRODUKCE_OD` | **nevyplňovat** = majitelka zapne evidenci sama tlačítkem v adminu (viz níže). Vyplněné = naplánovaný počátek s časovou zónou, např. `2027-01-01T00:00:00+01:00` (nejdřív 1. 11. 2026), tlačítko se pak nenabízí. Po prvním zápisu je počátek **neměnný** |
| `EET_EIC`, `EET_ID_PROVOZ`, `EET_ID_POKL` | produkční identita |
| `EET_CERT_PEM`, `EET_KLIC_PEM` (+ `EET_KLIC_HESLO`) | cesty k Secret Files |
| `EET_DOHLED_EMAIL` | příjemci upozornění |
| `EET_TIMEOUT_MS` | volitelně (výchozí 5000, minimum 2000) |

Chybějící nebo nesprávná hodnota znamená, že EET zůstane vypnuté. Admin i dohled pak hlásí důvod
(např. testovací certifikát, chybějící `ano`, jiný počátek než v databázi).

### Zapnutí tlačítkem v adminu (bez `EET_PRODUKCE_OD`)
Po nastavení proměnných a restartu ukáže Účetnictví → EET „✅ EET je připravené, ale ještě
NEZAPNUTÉ“ s identitou a platností certifikátu. Do kliknutí se nic neeviduje, prodej funguje beze
změny a „🔌 Ověřit spojení“ jde použít. **▶️ Zapnout evidenci EET** + napsat `ZAPNOUT` zapíše
počátek = okamžik kliknutí do `eet_provoz` (neměnná tabulka, platí i po restartu, bez restartu
serveru). Prodej rozpracovaný v okamžiku kliknutí se ještě neeviduje. Druhé kliknutí nic nemění.
Vypnout z adminu nejde – nouzově jen odebráním `EET_PROSTREDI` (oddíl „Vypnutí“). Tlačítko se
neukáže, když konfigurace neprošla (chyba je vidět v adminu) nebo neběží fronta odesílání.

### Kontrola po zapnutí
1. Účetnictví → EET: prostředí `produkce`, EIČ, jednotka, pokladna, platnost certifikátu, počátek evidence.
2. „🔌 Ověřit spojení“ pošle ověřovací zprávu (kód 0) do produkčního EET. Nic se tím neeviduje.
3. První skutečný prodej po počátku evidence: pokladna ukáže POK **bez** „-ff“ a bez označení TEST.
4. První kontrola dohledu dorazí e-mailem jen při problému. Funkčnost příjmu lze ověřit dočasně
   krátkým `EET_DOHLED_CERT_DNI` (např. 400 dní – certifikát pak „brzy končí“) a pak vrátit.

### Bezpečná zkouška doručení upozornění (bez EET, bez tržeb, bez produkčních dat)
Ověří jen doručení přes Resend oběma adresám z `EET_DOHLED_EMAIL` – obchází `Dohled`/`eet_dohled`
i `eet_udalosti`, takže se nic neaktivuje, nezapisuje ani nemění:
1. Jednorázově, LOKÁLNĚ (ne na Renderu, ne v repozitáři) spustit skript, který zavolá přímo
   `routes/emaily.js` → `odeslat_dohled_eet({ prijemci, predmet, text })` se skutečnými dvěma
   adresami a textem zřetelně označeným jako zkouška (např. „[ZKOUŠKA] Dohled EET – ověření
   doručení, žádná skutečná událost“).
2. `RESEND_API_KEY` dočasně jen v proměnné prostředí dané relace (z Render dashboardu, nikam
   neukládat, do žádného logu, nikdy do gitu); skript samotný se nikam necommituje.
3. Skript nenačítá `db/pool`, `lib/eetKonfigurace` ani `lib/eetUdalosti` – žádné připojení
   k databázi, žádný dotaz, `EET_PROSTREDI` zůstává nenastavené.
4. Po běhu jen ověřit, že obě schránky zprávu dostaly (odesílatel, předmět, formátování), a
   `RESEND_API_KEY` z prostředí relace odstranit.

**Přesný příkaz** (spustit v kořeni repozitáře, lokálně, `RESEND_API_KEY` dosadit jen na tento
jeden běh; `prijemce1`/`prijemce2` nahradit skutečnými adresami majitelky):
```bash
RESEND_API_KEY=... node -e "
require('./routes/emaily').odeslat_dohled_eet({
  prijemci: ['prijemce1@detskekrucky.cz', 'prijemce2@detskekrucky.cz'],
  predmet: '[ZKOUŠKA] Dohled EET – ověření doručení',
  text: 'Jednorázová zkouška doručení upozornění dohledu EET. Nejde o skutečnou událost, EET se nezapnulo, žádná data se neměnila.'
}).then(() => console.log('odesláno')).catch(e => { console.error(e.message); process.exit(1); });
"
```
Nic jiného se nenačítá (žádné `db/pool`), takže příkaz nepotřebuje `DATABASE_URL` ani běžící server.

### Vypnutí / návrat po zapnutí B
- **Zákonná povinnost evidovat trvá.** Vypnutí je jen nouzové řešení, ne návrat do stavu před EET.
- **Dočasné vypnutí:** odebrat `EET_PROSTREDI`. Nové události nevznikají. Už vzniklé neodeslané
  události zůstanou v databázi (`ceka`) a po opětovném zapnutí se **stejnou identitou** se odešlou.
  `EET_PRODUKCE_OD` neměnit.
- **Návrat kódu:** jen na verzi, která obsahuje EET frontu (commit `97ff558` nebo novější). Na `98593ee` (bez EET) je po zapnutí B návrat zakázaný.
  Starší verze neodeslané události neodešle a povinnost by zůstala nesplněná. Návrat kódu nemaže
  události, potvrzení ani frontu – migrace nic nemažou a databáze mazání událostí a pokusů
  zakazuje (triggery).
- **Obnova zálohy databáze** po zapnutí B: platí oddíl A4. Export tabulek EET sám nestačí,
  zachovat a sladit se musí všechny novější obchodní, finanční i skladové operace.
  Události a POK nesmí zmizet, jinak by tržby byly evidované bez dokladu v systému.
- Testovací události z jiného prostředí se nikdy nepřenesou. Prostředí a identita události jsou
  neměnné a fronta posílá jen vlastní. Admin je ukazuje jako „z jiného prostředí – neodešlou se“.

---

## C. Integrační větev `eet-integrace-main` – dvě jednotky + v1.2b + oprava duplicity ceny (2026-12-27)

Sloučení `eet-dve-jednotky-main` + `eet-v12b-doc-test` + `prodejna-oprava-ceny-duplicita` z `origin/main`
(`cc88ba5`), bez konfliktů.

**NASAZENO 28. 12. 2026** (komit `20e68b7`, fast-forward `cc88ba5..20e68b7`, EET/Fio zůstaly
VYPNUTÉ) – po nasazení ověřeny web, admin, API (200/403 podle očekávání). Kroky 1, 3 a 4
z „Postupu nasazení“ níže jsou tedy HOTOVÉ; kroky 2 a 5 (proměnné `EET_ID_PROVOZ_ESHOP`/
`EET_ID_POKL_ESHOP` na Renderu) zůstávají otevřené – bez nich kód funguje beze změny (jedna
jednotka „prodejna“). Popis níže je ponechán jako původní plán, jen doplněný o stav.

### Ověřeno
- Plná regrese `node --test`: **809/809 OK**.
- Migrace 2× (simulace restartu) na IZOLOVANÉ KOPII **skutečné** produkční zálohy
  (`zaloha-prod-20261215-0658.dump`, lokálně nejnovější dostupná, stará 12 dní) –
  `scripts/overeni-migrace.js`: **OVĚŘENÍ PROŠLO** (dosavadní finanční sloupce beze změny, účetní
  součty shodné, 0 e-mailů, 0 síťových volání, EET tabulky a ochranné triggery založené, nic
  zaevidováno/zapnuto). Záloha je 12denní – pokud mezi tím do `main` přibude další kód, ověření se
  před ostrým nasazením zopakuje na čerstvější záloze (stejná podmínka jako A1 bod 2).

### Konfigurace jednotek (připraveno, NENASTAVENO na Renderu)
Nové proměnné se PŘIDÁVAJÍ ke stávajícím `EET_EIC`/`EET_ID_PROVOZ`/`EET_ID_POKL` (ty se neměnní):
```
EET_ID_PROVOZ_ESHOP=712161
EET_ID_POKL_ESHOP=ESHOP-1   # návrh, volný text 1-20 znaků - na rozdíl od ID_PROVOZ není v DIS+
```
- `EET_ID_PROVOZ=113341` (prodejna) – hodnota na Renderu dnes není v repozitáři vidět. **Před
  zadáním potvrdit s majitelkou, že 113341 je SHODNÉ se stávající produkční hodnotou** – pokud ne,
  nejde o pouhé přidání e-shopu, ale o změnu identity už používané jednotky (jiná, rizikovější
  operace, mimo rozsah této přípravy).
- `EET_ID_POKL_ESHOP` je jen návrh, potřebuje potvrzení majitelky.
- Bez obou proměnných se e-shop jednotka nepoužije (`jednotkaEshop = jednotkaProdejna`, zpětná
  kompatibilita, ověřeno testem) – lze tedy nasadit KÓD bez okamžitého zadání proměnných.

### Kompatibilita starého adminu s novým API (staggered rollout admin.html ↔ Render)
`admin.html` se nasazuje na GitHub Pages ODDĚLENĚ od backendu na Renderu (`scripts/web/verejne-soubory.js`).
- `lib/eetKonfigurace.js` `popis()` jen PŘIDÁVÁ pole `id_provoz_eshop`/`id_pokl_eshop` – starý
  admin.html je ignoruje beze změny. `eet-dve-jednotky-main` nemá žádnou admin úpravu. Bez rizika.
- **Jediné reálné riziko**: `PUT /prodejna/:id/polozka-cena` nově VYŽADUJE `oprava_klic` (ochrana
  duplicity, `prodejna-oprava-ceny-duplicita`). Starý (ještě nenačtený nový) admin.html ho neposílá
  → než se admin.html na Pages/v prohlížeči aktualizuje, dostane uživatel při opravě ceny položky
  400 „Chybí platný identifikátor opravy – obnovte stránku.“ Celé je v jedné transakci – nic se
  nezapíše, žádná ztráta dat, jen dočasná nefunkčnost téhle jedné funkce do obnovení stránky (F5).
  Opačný směr (nový admin.html → starý backend) neriskuje nic: `oprava_klic` by starý backend jen
  ignoroval jako neznámé pole.

### Ochrana proti duplicitám a retry (ověřeno, beze změny)
- EET fronta: retry po výpadku nemění jednotku události (`test/eet-jednotky-postgres.test.js`),
  transportní vrstva v1.2b (`test/eet-fronta-transport.test.js`) – obojí v 809/809 výše.
- Oprava ceny položky: `prodejna_oprav_klice` – stejný klíč+stejná data vrátí uložený výsledek
  (`opakovane:true`), stejný klíč+jiná data = 409 (`test/prodejna-oprava-ceny-postgres.test.js`
  a `...-samostatny-...`).

### Postup nasazení (návrh, čeká na pokyn „nasaď“)
1. ~~Pokud mezi tím do `main` přibyl další kód, zopakovat ověření migrace na ČERSTVĚJŠÍ záloze.~~ HOTOVO.
2. **OTEVŘENO** – s majitelkou potvrdit `EET_ID_PROVOZ_ESHOP`/`EET_ID_POKL_ESHOP` a že `113341`
   souhlasí se stávající prodejní hodnotou.
3. ~~Merge `eet-integrace-main` → `main`, mimo otevírací dobu prodejny.~~ HOTOVO (`20e68b7`, 28. 12. 2026).
4. ~~Push → Render i GH Pages, zkontrolovat Kontrola plateb a Účetnictví → EET.~~ HOTOVO – web/admin/API
   ověřeny po nasazení, EET/Fio zůstaly vypnuté.
5. **OTEVŘENO** – teprve POTÉ, samostatně, přidat `EET_ID_PROVOZ_ESHOP`/`EET_ID_POKL_ESHOP` na
   Render a restart – bez nich kód funguje beze změny (jedna jednotka), netřeba spěchat.
6. **OTEVŘENO** – majitelku upozornit na F5 v admin.html kvůli bodu výše (oprava ceny položky).

### Rollback
- Před prvním zápisem nové verze do produkční DB: běžný revert/redeploy `cc88ba5`, schéma jen
  PŘIBYLO (`prodejna_oprav_klice`; u dvou jednotek nic, dokud nejsou env proměnné nastavené).
- PO prvním zápisu nové verze: návrat kódu se stejně jako u `98593ee` (A3) **NEPROVÁDÍ** – místo
  návratu zastavit dotčenou operaci (např. dočasně schovat tlačítko oprava ceny v adminu) a opravit
  novou verzi.
- `EET_ID_PROVOZ_ESHOP`/`EET_ID_POKL_ESHOP`: dokud nejsou na Renderu nastavené, jsou bez účinku.
  Jejich smazání/nenastavení je bezpečný rollback bez dopadu na už zaevidované doklady (jednotka je
  u události EET neměnná, hlídá DB trigger).

---

## D. Finální postup aktivace produkční evidence – shrnutí k 2026-12-28

Shrnuje oddíl B (podmínky, proměnné, tlačítko) do jednoho pořadí kroků, doplněné o stav ověřený
touto finální kontrolou (viz níže) a o metodiku z `docs/eet-rozhodnuti.md` (body 1–10, naposledy
auditováno proti Metodickému pokynu EET 2.0 v1.0 GFŘ, bod 8). Nic z tohoto postupu nebylo spuštěno –
je to jen návod pro majitelku/vývojářku, až přijde pokyn aktivaci provést.

### Co je dnes hotové (kód, nasazeno, beze změny od této kontroly)
- Kód EET fronty, retry, dohledu a ochrany proti zpětnému datování (DB trigger `eet_udalost_vznik`
  + `vytvoreno >= eet_provoz.zapnuto_od`) – vše na `main`, ověřeno čtením kódu 2026-12-28.
- Dvě evidenční jednotky (prodejna/e-shop) – kód sloučen a nasazen (`20e68b7`), proměnné pro e-shop
  jednotku zatím NENASTAVENÉ na Renderu (bezpečné, zpětně kompatibilní – jednotka zůstává „prodejna“).
- Metodika podle posledního dostupného pokynu FS (Metodický pokyn EET 2.0 v1.0, GFŘ, staženo
  27. 12. 2026) auditována a potvrzena (`docs/eet-rozhodnuti.md` bod 8): POK mimo účtenku v pořádku,
  dat_trzby u vratky = okamžik vrácení, jednotka skutečné vratky podle aktuálního místa vrácení,
  lhůty a doba odezvy odpovídají. Jediný zbývající nejasný bod (storno dědí jednotku PŮVODNÍ
  transakce, metodicky neověřeno vůči opravě) **zůstává neimplementovaný** – dopad dnes nulový
  (jediná aktivní jednotka).
- Ochrana proti nesprávnému zadání kontaktní platby mimo prodejnu – ověřena testy
  (`test/admin-platby.test.js`, `test/volna-platba-kontakt-postgres.test.js`, 2026-12-28).

### Co chybí a musí dodat majitelka/účetní (nelze ověřit z tohoto prostředí)
1. **Produkční identita** (EIČ, číslo evidenční jednotky provozovny z DIS+, označení pokladny) –
   dosud nezadáno na Renderu (`EET_EIC`/`EET_ID_PROVOZ`/`EET_ID_POKL`, oddíl B bod 2).
2. **Produkční pokladní certifikát** z CA EET (DIS+ → MOJE daně), převedený na PEM a nahraný na
   Render jako Secret Files (`EET_CERT_PEM`, `EET_KLIC_PEM`, oddíl B bod 3) – platnost certifikátu
   nejde ověřit odsud (soubor existuje jen na Renderu).
3. **`EET_DOHLED_EMAIL`** – e-mail(y) majitelky pro upozornění dohledu; bez nich jde vše jen do
   logu, kde to nikdo neuvidí (oddíl B bod 4). Doručení lze bezpečně vyzkoušet postupem výše
   („Bezpečná zkouška doručení upozornění“) ještě PŘED ostrým zapnutím.
4. **Render „always on“ (placený plán)** – potvrzení, že instance neusíná; jinak fronta po výpadku
   nedoběhne opakování (oddíl B bod 5). Nejde ověřit z tohoto prostředí.
5. Potvrzení s majitelkou, že `EET_ID_PROVOZ=113341` na Renderu souhlasí se stávající hodnotou
   prodejny (oddíl C krok 2) – jen pokud se chystá i zapnutí e-shopové jednotky; pro samotné
   zapnutí produkce (jedna jednotka) to není potřeba.

### Pořadí kroků při aktivaci (až budou body 1–4 výše hotové)
1. Uzavřená rozhodnutí z `docs/eet-rozhodnuti.md` body 1–3 zůstávají v platnosti beze změny kódu
   (jsou už v `main` od fáze A) – není co dodatečně nasazovat.
2. Nastavit NAJEDNOU proměnné z tabulky v oddíle B („Proměnné na Renderu“): `EET_PROSTREDI=produkce`,
   `EET_PRODUKCE_POVOLENA=ano`, identitu, cesty k certifikátu, `EET_DOHLED_EMAIL` –
   **`EET_PRODUKCE_OD` nevyplňovat**, aby majitelka zapnula evidenci sama tlačítkem v okamžiku,
   který si zvolí (ne automaticky o půlnoci). Restart Renderu.
3. Účetnictví → EET: zkontrolovat, že admin hlásí „✅ EET je připravené, ale ještě NEZAPNUTÉ“
   se správnou identitou a platností certifikátu. Pokud ne, oprava konfigurace PŘED kliknutím.
4. „🔌 Ověřit spojení“ – ověřovací zpráva do produkčního EET, nic se tím neeviduje.
5. V klidné chvíli (mimo špičku prodejny) kliknout **▶️ Zapnout evidenci EET** a napsat `ZAPNOUT`.
   Od tohoto okamžiku se eviduje. Nelze vzít zpět (počátek je neměnný).
6. Zkontrolovat první skutečný prodej po aktivaci: pokladna ukáže POK BEZ „-ff“ a bez označení TEST.
7. Sledovat Účetnictví → 🔎 Kontrola plateb a dohled EET (e-mail jen při problému) několik dní po
   spuštění.

### Co aktivaci neblokuje (vědomě ponecháno otevřené)
- `EET_ID_PROVOZ_ESHOP`/`EET_ID_POKL_ESHOP` – lze zapnout produkci s jedinou jednotkou „prodejna“ a
  e-shopovou jednotku doplnit samostatně později (oddíl C).
- Storno vs. skutečná vratka a dědění jednotky (`docs/eet-rozhodnuti.md` bod 8, „Zůstává otevřená“) –
  dopad dnes nulový při jediné aktivní jednotce.
- Tisk POK na účtence – metodicky NENÍ povinný (bod 8), takže není důvod čekat na jeho doplnění.
