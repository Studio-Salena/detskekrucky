# EET – otevřená rozhodnutí před produkční evidencí

Body 1–4 jsou **uzavřené rozhodnutím majitelky 25. 11. 2026** (souhrn níže), **bod 3 nahrazen
2. 12. 2026** (níže), bod 5 zůstává otevřený. Původní popis nejasností je u každého bodu ponechán
jako podklad.

## Rozhodnutí 2. 12. 2026 – nahrazuje bod 3 z 25. 11. (potvrzeno majitelkou / účetní)

Dárkový poukaz i plastová karta na peněžní částku = platba v omezené síti (popis položek kap. 13):

| Operace | celk_trzba | urceno_cerp_zuct | cerp_zuct |
|---|---|---|---|
| prodej / nabití u pultu (hotově, kartou, QR; i úhrada poukazu z e-shopu u pultu, volná platba s účelem „poukaz“) | +nabito | +nabito | – |
| nákup / úhrada přes e-shop na dálku (převod, karta online) | neeviduje se | | |
| nákup u pultu placený zaplaceným kreditem | +vyčerpáno | – | +vyčerpáno |
| kontaktní doplatek k poukazu | +doplatek (v téže zprávě) | – | – |
| vrácení zboží zpět na poukaz (k evidovanému čerpání) | −vráceno | – | −vráceno |
| vrácení peněz za poukaz u pultu | −vráceno | −vráceno | – |

- Body 1 a 2 platí dál: čerpání **darovaného** a **nedoloženého** (historického) kreditu se neeviduje;
  do `cerp_zuct` jde jen kredit se zaplaceným základem (`kredit_casti.eet_pravidlo = 'cerp_zuct'`).
- Čerpání v e-shopu se neeviduje (není kontaktní).
- Bod 4 (volná platba): účel se zadává při přijetí a určuje `urceno_cerp_zuct`; pozdější přiřazení
  zprávy neopravuje. Proto platbu u pultu, ke které už vznikla událost EET, **jde přiřadit jen
  v souladu s účelem z přijetí** (rozhodnutí 2. 12. 2026): „za zboží“ jen objednávce, „na poukaz“
  jen poukazu, jinak 409 (`overitUcelVolnePlatby` v `lib/evidencePlateb.js`). Chybně zadaný účel
  se řeší mimo přiřazení (vrácení / storno platby a nové zapsání). Převody a platby bez události
  EET (zapsané s vypnutým EET) se nehlídají.
- Už vzniklé události (podle pravidla z 25. 11.) se nepřepisují ani zpětně neopravují; produkce
  ke dni změny nic neevidovala.
- Ověřeno: `test/eet-postgres.test.js` (A2–A17, C2) a skutečně odesláno na Playground
  (`scripts/eet-playground.js`, 2. 12. 2026 – zprávy s `urceno_cerp_zuct` i `cerp_zuct` potvrzené).

## Rozhodnutí 25. 11. 2026 (majitelka)

1. **Darovaný poukaz:** eviduje se jen doplatek zákazníka, čerpání daru ne.
2. **Historické (nedoložené) poukazy:** čerpání se neeviduje.
3. **(NAHRAZENO 2. 12. 2026, viz výše)** **Poukazy obecně:** eviduje se příjem platby za poukaz (prodej, nabití karty) jako běžná tržba
   `celk_trzba`, uplatnění poukazu se neeviduje. `urceno_cerp_zuct` ani `cerp_zuct` se neuvádějí.
   Vrácení zboží na poukaz (bez peněz) se neeviduje, vrácení peněz za poukaz u pultu = záporná tržba.
4. **Volná platba:** z bodu 3 plyne, že změna účelu (zboží ↔ poukaz) tržbu nemění – opravné zprávy
   nevznikají.

Pozor: bod 3 se liší od výkladu kap. 13 (voucher na blíže nespecifikované zboží = omezená síť,
eviduje se nabití i čerpání). Doporučeno nechat rozhodnutí potvrdit účetní; při změně by se
pravidlo upravilo v `lib/eetUdalosti.js` (`spocitat`) a už odeslané zprávy by se nepřepisovaly.

Implementace: `lib/eetUdalosti.js`, testy `test/eet-postgres.test.js` (A2–A15).

---

Stav k 18. 11. 2026 (původní text). Tato pravidla **nebyla uzavřená**. Aplikace je zatím řeší opatrně: nic
neeviduje potichu a nic nepředstírá. Úspěšné odeslání na Playground jen dokazuje, že zpráva
technicky prošla (formát, podpis, kritické kontroly). **Neříká nic o tom, zda je obchodní
pravidlo správné.** Playground nekontroluje, jestli má poukaz být `urceno_cerp_zuct`, ani jestli
se dar má evidovat.

Podklady: Popis položek datové zprávy v1.0 (kap. 4, 5.3, 12–14) a Popis datového rozhraní v1.2.
Zdroje a otisky jsou v `docs/eet-krok3.md`.

Kam s dotazy:
- daňová poradkyně / účetní (stanovisko pro poplatníka),
- Finanční správa: dotazy veřejnosti, kategorie EET (https://app.fs.gov.cz/dotazy-verejnosti/dotaz/kategorie/EET), nebo epodpora@fs.gov.cz.

---

## 1. Darovaný kredit (poukaz zdarma) – UZAVŘENO 25. 11. 2026

**Jak to funguje teď:** čerpání darovaného kreditu vytvoří samostatnou událost ve stavu
„vyžaduje rozhodnutí“. Ta se neodešle. Peníze zaplacené k nákupu navíc (doplatek) se evidují
normálně. Majitelka rozhodne v adminu („evidovat“ / „neevidovat“) s odůvodněním a rozhodnutí je
konečné.

**Konkrétní nejasnost:** Evidovanou tržbou je podle definice platba zakládající rozhodný příjem,
nebo „následné čerpání **té platby**, která zakládá rozhodný příjem“. U darovaného poukazu žádná
platba nebyla. Možnosti jsou dvě:
- (a) čerpání daru není evidovaná tržba, ekonomicky jde o slevu. Podle kap. 5.3 se eviduje jen
  skutečně přijatá částka, takže by se evidoval jen doplatek.
- (b) čerpání se eviduje jako `cerp_zuct`.

Podklady nerozhodují ani pro jednu možnost. U (b) navíc není jasné, jestli by takové čerpání
nezkreslilo `cerp_zuct` proti `urceno_cerp_zuct`, protože nabití nikdy neproběhlo.

**Co je potřeba k uzavření:**
1. Seznam situací, kdy darované poukazy vznikají: soutěž, kompenzace reklamace, reklama, dárek
   zaměstnanci. Každá může mít jiné daňové zacházení.
2. Jak se dar vede v účetnictví / daňové evidenci (sleva, reklamní náklad).
3. Písemné stanovisko poradkyně nebo odpověď FS na konkrétní příklad: „Darovaný poukaz 500 Kč,
   zákazník nakoupí za 800 Kč, 500 Kč z poukazu, 300 Kč kartou – co obsahuje datová zpráva?“
4. Podle odpovědi upravit pravidlo v `lib/evidencePlateb.js` (`pravidloEet`: darovaný → `nevyreseno`)
   na konečné pravidlo. Rozhodnutí přijatá v adminu do té doby zůstanou zaznamenaná.

## 2. Nedoložený kredit (historické poukazy bez dokladu prodeje) – UZAVŘENO 25. 11. 2026

**Jak to funguje teď:** zůstatek poukazu z doby před evidencí plateb dostane při prvním použití
vklad „počáteční stav“ s původem `nedolozeny`. Jeho čerpání vytvoří událost „vyžaduje rozhodnutí“
(stejně jako u daru).

**Konkrétní nejasnost:** Nevíme, jestli byl takový poukaz zaplacený a jak (hotově, převodem),
nebo jestli byl darovaný. Prodej proběhl před účinností EET 2.0, takže se tehdy neevidoval.
Otevřené otázky:
- Je čerpání zaplaceného, ale neevidovaného nabití evidovanou tržbou (`cerp_zuct`)? Kap. 13
  posuzuje nabití a čerpání samostatně, což ukazuje spíš na „ano“.
- Jak zacházet s poukazy, u kterých nejde doložit, že byly zaplacené?
- Řeší to přechodná ustanovení zákona č. 180/2026 Sb.?

**Co je potřeba k uzavření:**
1. Výpis historických poukazů se zůstatkem: kód, datum vydání, hodnota, zůstatek, kde byl prodán.
   Lze vzít z tabulky `darkove_poukazy`, kde `platba_stav = 'historicky'` a `zustatek > 0`.
2. Dohledání v účetnictví / pokladní knize, které z nich byly zaplacené. Zaplacené jde případně
   převést na zaplacený základ, ale jen podle dokladu – historie se nedoplňuje odhadem.
3. Stanovisko poradkyně k přechodným ustanovením (úplné znění zákona je na eet.gov.cz) a k čerpání
   kreditu nabitého před účinností.

## 3. Klasifikace dárkových poukazů (omezená síť ×, nebo poukaz na konkrétní zboží) – UZAVŘENO 25. 11. 2026

**Jak to funguje teď:**
- prodej a nabití poukazu (i plastové karty) se eviduje jako `celk_trzba` + `urceno_cerp_zuct`,
- uplatnění u pultu jako `celk_trzba` + `cerp_zuct`,
- vrácení zboží na poukaz jako záporné `cerp_zuct`,
- prodej v e-shopu převodem a čerpání v e-shopu se neevidují (nejde o kontaktní platbu).

**Konkrétní nejasnost:** Kap. 13 rozlišuje dva druhy poukazů:
- poukaz na **konkrétní zboží či službu**: eviduje se jen jeho nákup, uplatnění ne
  (příklad 4, masáž),
- **voucher na nákup blíže nespecifikovaného zboží** nebo nabíjecí nosič: jde o platbu v omezené
  síti, eviduje se nabití (`urceno_cerp_zuct`) i čerpání (`cerp_zuct`).

Poukazy obchodu jsou hodnotové (100–50 000 Kč), platí na libovolné zboží v prodejně i v e-shopu,
čerpají se postupně, platí 1 rok a karty jdou znovu nabít. To odpovídá druhé skupině. Jde ale
o výklad, ne o potvrzené pravidlo. Při opačném výkladu by se čerpání neevidovalo vůbec a
`urceno_cerp_zuct` by se neuvádělo.

**Co je potřeba k uzavření:**
1. Text podmínek poukazu a karty: co je na poukazu / kartě, VOP, platnost, převoditelnost,
   vrácení peněz.
2. Potvrzení poradkyně (nebo odpověď FS) na popis: „hodnotový poukaz / dobíjecí karta na libovolné
   zboží obchodu, postupné čerpání“.
3. Při opačném výkladu změnit mapování v `lib/eetUdalosti.js` (`spocitat`) a vyjasnit, co s už
   evidovanými zprávami (oprava novými událostmi, ne přepis).

## 4. Datum opravných zpráv u volné platby – ODPADÁ (opravy nevznikají)

**Jak to funguje teď:** účel volné platby u pultu se zadává při přijetí, tržba vzniká hned.
Když pozdější přiřazení účel změní, vzniknou dvě opravné zprávy, obě **s datem a časem opravy**:
- záporná s dosavadním rozdělením,
- kladná se správným rozdělením.

Celková tržba se nemění, posune se jen `urceno_cerp_zuct`.

**Konkrétní nejasnost:**
- Kap. 4 určuje datum jen u vrácení peněz (= okamžik vrácení). U opravy bez pohybu peněz říká
  jen „s ohledem na konkrétní okolnosti … bez zbytečného odkladu po zjištění“.
- Není jasné, jestli má kladná oprava nést spíš **původní** čas přijetí platby (popisuje původní
  platbu se správným rozdělením). Pak by šlo o zprávu s datem v minulosti.
- Není jasné ani to, jestli je oprava čistě v rozdělení (`urceno_cerp_zuct`) u FS žádoucí, nebo
  zda by stačilo nechat původní zprávu beze změny.

**Co je potřeba k uzavření:**
1. Odpověď FS nebo poradkyně na příklad: „1000 Kč hotově přijato 10:00 jako platba za zboží,
   ve 14:00 zjištěno, že jde o nabití poukazu. Jaké opravné zprávy a s jakým `dat_trzby`?“
2. Alternativa bez oprav: zakázat pozdější změnu účelu u kontaktních plateb (přiřadit jde jen
   v souladu s účelem z přijetí) a chybné zadání řešit jinak. To je provozní rozhodnutí majitelky.

## 5. Další otevřené body (provoz)

- **POK na účtence: VYŘEŠENO** (bod 8 níže, 2026-12-27) – POK se na účtence netiskne, je vidět
  jen v administraci (Účetnictví → EET a historie prodejů, shoduje se s `CLAUDE.md`). Metodický
  pokyn k aplikaci zákona o evidenci tržeb (GFŘ, verze 1.0, str. 48, kap. 7.1.2) to potvrzuje
  přímo: „ZoET nestanoví povinnost vystavit účtenku… Povinně údaje z evidence tržeb uvádět
  nemusí.“ Tisk POK na účtenku by byl taky v pořádku, ale není povinný – `docs/eet-krok3.md`
  bod 4 otevřených otázek, který to dřív vedl jako nevyřešené, je tímto zodpovězen.
- **Produkční identita:**
  - EIČ majitelky (podle toho, zda má DIČ, jinak CZ + RČ nebo VČP z DIS+),
  - číslo evidenční jednotky provozovny v Hulíně z DIS+,
  - označení pokladny,
  - pokladní certifikát z CA EET (DIS+).
- **Platby zapsané mimo prodejnu: OVĚŘENO** – kontaktní platba se smí zapisovat jen tam, kde
  skutečně proběhla (evidenční jednotka = provozovna). V adminu (`admin.html`, volná platba
  v Účetnictví → Platby a dobírky) nemá výběr okolností (`<select id="vpKontakt">`) výchozí
  hodnotu a odeslání bez výběru u karty/QR/převodu blokuje chyba (`CHYBA_KONTAKT`); u hotovosti
  jde vždy jen o osobní kontakt (pole se skryje, server zadání „na dálku“ u hotovosti i tak
  tvrdě odmítne). Server (`routes/evidencePlateb.js` `POST /volna`, `urcitKontakt` v
  `lib/evidencePlateb.js`) výslovnou volbu respektuje – „na dálku“ u karty/QR/převodu žádnou
  tržbu u pultu nevytvoří. Ověřeno testy `test/admin-platby.test.js` a
  `test/volna-platba-kontakt-postgres.test.js` (2026-12-28).

## 6. Okolnosti platby a vratky (etapy 1–3A, 2026-12) – právně NEOVĚŘENO

Technická změna (sloupec `platby.kontakt_zdroj`, výslovný `kontakt` od klienta, odvozená hodnota pro
staré klienty); právní výklad musí potvrdit účetní, než se EET zapne.

- **Vratky:** vratka peněz dědí okolnosti (kontaktní / na dálku) z původní platby (`vraci_id`), ne ze
  způsobu vrácení. Vrácení převodem za evidovanou platbu u pultu je proto záporná tržba (dřív
  se neevidovalo). Právně NEOVĚŘENO: zda se vrácení evidované tržby eviduje vždy stejně bez ohledu
  na způsob vrácení. Opakování nic nezdvojí (klíč platby, řádek události nejvýš jednou).
- **Osobní odběr s poukazem:** původně nevyřešené, v etapě 3B vyřešeno – viz oddíl 7.
- **Stripe (online karta):** `routes/platby.js` zatím nezapisuje do evidence plateb ani do EET.
  Podmínka budoucí aktivace (`STRIPE_ENABLED`): nejdřív zapisovat platbu s výslovným kontextem
  „na dálku“ a ověřit výklad; do té doby Stripe nezapínat.

## 7. Etapa 3B – nabití a čerpání samostatně, vratky (2026-12)

Podklad: FS, Popis položek datové zprávy v1.0 (5. 10. 2026; SHA-256 v `docs/eet-krok3.md`), **str. 4–16** (obsah zprávy, kap. 12–14)
a **str. 25–27** (kap. 4 Storno a oprava). EET zůstává vypnuté.

| Situace | Zpráva | Podklad |
|---|---|---|
| Nabití poukazu / karty u pultu | `celk_trzba` = `urceno_cerp_zuct` | str. 13 př. 1 |
| Nabití na dálku (převod, karta online) | neeviduje se | str. 12–13 (jen kontaktní platba) |
| Čerpání ZAPLACENÉHO kreditu u pultu – i když byl poukaz koupen na dálku | `celk_trzba` = `cerp_zuct` | str. 12–14: nabití a čerpání se posuzují každé zvlášť, čerpání jen „kontaktním způsobem“ |
| Kombinace kredit + peníze u pultu | jedna zpráva, `celk` = peníze + čerpání, `cerp` = čerpání | str. 10 př. 2, str. 13 př. 1 |
| Uplatnění poukazu při objednání na webu, i s osobním odběrem | neeviduje se (`kontaktni = false`, `neeviduje`) | str. 12–14; kredit se odečte na webu bez osobního kontaktu. Doplatek zaplacený na prodejně je samostatná kontaktní tržba (str. 10 př. 1) |
| Vratka zboží placeného kreditem zpět na kartu | záporné `celk` i `cerp` | str. 14 př. 3 |
| Vratka PENĚZ za zboží placené i kreditem (peněžní část) | záporné `celk`, bez `cerp` a `urceno` | str. 15 „Upozornění“ |
| Vrácení peněz za nepoužité nabití | záporné `celk` i `urceno` | str. 25 (storno evidované tržby) |
| Vratka převodem za evidovanou platbu u pultu | záporné `celk` – DOBROVOLNÁ evidence | str. 25 (nezpochybňováno), str. 27 př. 5; zachováno z etapy 3A |
| Vratka platby, která nebyla evidovaná | neeviduje se | str. 25, str. 27 př. 4 |

- Poukaz za peníze na nespecifikované zboží je platba v omezené síti (nabití + čerpání). Poukaz na konkrétní zboží nebo službu (str. 15 př. 4) se
  nabíjí a čerpá jen jako prodej poukazu bez položek čerpání – naše poukazy tak nejsou, proto pravidla výše.
- Vratka neukládá vazbu na původní zprávu (str. 25: storno nemá UUID ani údaje původní zprávy); `dat_trzby` = okamžik vrácení, jednotka a pokladna
  podle toho, kde k vrácení došlo (str. 26–27). `dat_trzby` se určí při vzniku události a opakované odeslání ho nemění; každý pokus má nové UUID
  a `prvni_zaslani = false` (str. 5), POK potvrzuje jen produkční odpověď (`-ff` = Playground, str. 16).
- Nepoužité položky se neposílají (str. 4): `urceno_cerp_zuct` a `cerp_zuct` jen nenulové, ověřeno v `test/eet-3b-postgres.test.js`.
- Peníze za poukaz nad peníze z dokladu nejdou vrátit (VOP: poukaz nelze směnit za hotovost), proto „vratka peněz místo kreditu“ vzniká jen u peněžní části.

**Beze změny a stále NEOVĚŘENO:** staré (historické, nedoložené) a darované kredity (`nevyreseno` / neeviduje se), smíšené vratky
(nabitý + darovaný + vrácený kredit v jednom čerpání), alternativní dvojice zpráv str. 14–15 (storno + nové nabití) – nepoužívá se.

## 8. Audit podle Metodického pokynu EET 2.0 v1.0 (GFŘ) – 2026-12-27

Nový zdroj – **nadřazený metodický výklad** (ne jen technický popis položek jako v oddíle 7). Podklad:
Metodický pokyn k aplikaci zákona o evidenci tržeb, GFŘ, verze 1.0, č. j. 94581/26/7100-10114-110525,
https://eet.gov.cz/assets/cs/cmsmedia/Metodicky_pokyn_EET_2-0_verze_1-0.pdf (staženo 27. 12. 2026).
Toto je nejnovější dostupný pokyn FS k EET 2.0 k datu auditu – pokud FS vydá novější verzi, je potřeba
audit zopakovat proti ní.

### Potvrzeno – beze změny kódu

- **POK na účtence není povinný** (str. 48, kap. 7.1.2): „ZoET nestanoví povinnost vystavit účtenku…
  Povinně údaje z evidence tržeb uvádět nemusí.“ Uzavírá bod 5 výše – POK jen v adminu je v pořádku,
  tisk by byl taky v pořádku, ale není potřeba.
- **Dobrovolná evidence je výslovně povolena** (str. 47–48, kap. 7.1.1), šířeji než jen u vratek – potvrzuje
  „nezpochybňováno“ z oddílu 7 obecným pravidlem.
- **Storno/oprava nejsou technicky vázány na původní zprávu** (str. 50) – žádné ID ani POK původní zprávy
  se neposílá. Shoduje se s `lib/eetZprava.js` a podruhé potvrzuje str. 25 Popis položek (oddíl 7).
- **Vrácení peněz: `dat_trzby` = okamžik vrácení** (str. 50) – potvrzeno podruhé. `lib/eetUdalosti.js`
  (`zaznamenat`) u běžných oprav/vratek používá `now()`, vyjma volné platby (tam `prijato_at`
  původní platby – jiný případ, platba tehdy skutečně přišla).
- **§ 19/2 doba odezvy ≥ 2 s, § 20 lhůta 48 h** (str. 48–49) – `lib/eetKonfigurace.js`
  (`Math.max(2000, ...)`) a `lib/eetFronta.js` (lhůta 48 h) už odpovídají.
- **Klasifikace poukazů** (str. 8–9, kap. 3.1.2–3.1.4): poukaz/karta na libovolné zboží s postupným
  čerpáním = platba v omezené síti, NE poukaz na konkrétní zboží/službu – posiluje rozhodnutí
  25. 11./2. 12. 2026, ale jde o aplikaci obecného pravidla na naši situaci, ne o stanovisko FS
  adresované přímo nám.
- **Kontaktní doplatek k poukazu = JEDNA zpráva s netto částkou** (str. 8–9) – odpovídá tabulce
  z rozhodnutí 2. 12. 2026, teď potvrzeno i nadřazeným metodickým pokynem.
- **E-shop a provozovna jako oddělené evidenční jednotky** (str. 41–42, příklad 2) – přesně odpovídá
  struktuře Dětských krůčků (viz `docs/eet-dve-jednotky-navrh.md`). Kap. 6.3 řeší TYPY a OZNÁMENÍ
  jednotek, ne dědění jednotky u opravy – k otázce dědění jednotky nic nového nepřidává.

### Vyřešeno a NASAZENO – jednotka u skutečné vratky (komity `5dac030`, `1bcc505`, 27. 12. 2026)

- **Skutečná vratka** (`vraceni`/`vraci_id`) v `urcitJednotku()` (`lib/eetUdalosti.js`) UŽ nededí
  jednotku PŮVODNÍ transakce – řídí se SKUTEČNÝM způsobem AKTUÁLNÍHO vrácení, přesně podle str. 50
  („kde k vrácení došlo TEĎ“). Past, na kterou je potřeba pamatovat: `r.kontaktni` na řádku vratky
  je ZDĚDĚNÉ z původní platby (`lib/evidencePlateb.js` `kontextVraceni()`, etapa 3A, potvrzeno
  `test/kontakt-platby-postgres.test.js`) a slouží jen k rozhodnutí „eviduje se“ (dobrovolná evidence
  i vratky převodem, str. 25) – pro JEDNOTKU se počítá nový, nezávislý signál přímo ze
  `zpusob_vraceni`, ne z `r.kontaktni` (podrobně bod 10 níže).
- **Oprava chybné tržby** (`storno_prijmu`/`storno_vraceni`/`storno_cerpani`, `opravuje_id`) dál
  dědí jednotku PŮVODNÍ události beze změny – metodicky zatím NEOVĚŘENO (viz „Zůstává otevřená“),
  úmyslně nedotčeno touto opravou.
- Sloučeno do `main` jako součást `eet-integrace-main` (komit `20e68b7`), nasazeno do produkce
  28. 12. 2026. Testováno: cílená sada i plná regrese při mergi, po nasazení ověřeny web/admin/API
  (EET zůstává vypnuté, žádný dopad na provoz).

### Zůstává otevřená (beze změny kódu)

- `dat_trzby` u opravy BEZ pohybu peněz (jen přecenění, žádný doplatek ani vratka): str. 50 dává pro
  tento případ („k uskutečnění platby ještě nedošlo… nebude docházet k vracení hotovosti“) volnost –
  „s ohledem na konkrétní okolnosti a zvyklosti… bez zbytečného odkladu“, bez pevného data. Otázku
  „1 zpráva netto, nebo 2“ (`docs/eet-oprava-ceny-navrh.md` bod 2) ale nerozhoduje – zůstává
  extrapolace. **Nejasné, neimplementováno.**
- **Oprava chybné tržby dědí PŮVODNÍ jednotku** – metodika v otázce JEDNOTKY mezi skutečnou vratkou
  a opravou chybné tržby nerozlišuje („technicky nevázáno na původní zprávu“, str. 50, platí stejně
  pro obojí); rozdíl je jen v DATU (viz výše). Kód přesto u opravy dál dědí jednotku PŮVODNÍ
  transakce beze změny – není prokázáno, že je to chyba (storno typicky opravuje omyl na místě, kde
  k němu došlo, takže dědění je v praxi často správně), ale ani že je to jistě v pořádku. **Nejasné,
  neimplementováno** – dopad dnes nízký (hlavní jednotka je pořád „prodejna“, e-shop jednotka se
  bez obou proměnných `EET_ID_PROVOZ_ESHOP`/`EET_ID_POKL_ESHOP` nepoužije).

## 9. Spolehlivost `zpusob_vraceni` jako signálu kontaktu – 2026-12-27 (dodatek k bodu 8)

Při ověřování komitu `5dac030` vyšlo najevo, že původní heuristika (`zpusob ≠ 'prevod'` = kontaktní)
u karty a QR nebyla podložená, jen odhadnutá – opraveno komitem `1bcc505`.

- **Hotovost** – vždy kontaktní. Vynucené pravidlo i u nové platby (`urcitKontakt()`,
  `lib/evidencePlateb.js`): hotovostní platbu nejde označit jako „na dálku“.
- **Převod** – vždy na dálku. Stejná konvence použitá všude v kódu (`naDalku = zpusob === 'prevod'`).
- **Karta, QR** – u vratky žádné vynucené pravidlo ani explicitní příznak kontaktu NEEXISTUJE.
  U nové platby (`prijem`) `urcitKontakt()` u těchto způsobů kontaktnost nikdy needvozuje ze `zpusob`,
  ale vyžaduje explicitní pole `kontakt` (osobní/na dálku) – u vratky žádné obdobné pole není, admin
  nabízí jen pevný výběr způsobu bez kontaktu. Odhad by tu znamenal hádat (karetní i QR platbu lze
  technicky zpracovat jak u přepážky, tak na dálku) – `urcitJednotku()` proto pro tyto dva způsoby
  u vratky ponechává ZDĚDĚNOU hodnotu z původní platby (status quo, ne nový odhad).
- Dopad dnes žádný – bez `EET_ID_PROVOZ_ESHOP`/`EET_ID_POKL_ESHOP` na Renderu existuje jen jedna
  jednotka „prodejna“ a nekontaktní řádky se nikdy neevidují, takže se otázka karty/QR u vratky dnes
  nijak neprojeví; relevantní až pro budoucí skutečné použití druhé (e-shop) jednotky.
- Testy beze změny (cílené testy `test/eet-jednotky-postgres.test.js` používají jen hotovost/převod,
  karta/QR tam nejsou), `test/kontakt-platby-postgres.test.js` (etapa 3A) beze změny prošel.
