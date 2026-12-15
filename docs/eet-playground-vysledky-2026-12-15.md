# Výsledek ověření proti EET Playgroundu (15. 12. 2026)

Kód: `46ca6c3` + oprava scénáře (`admin_verze: 2`). Prostředí: oficiální Playground, EIČ CZ00000019, certifikát platný do 14. 5. 2027, izolovaná dočasná DB. EET v produkci zůstává VYPNUTÉ.

Potvrzení z Playgroundu NEJSOU evidence tržeb. Právně otevřené scénáře se netestovaly (`docs/eet-rozhodnuti.md`).

| Krok | Výsledek |
|---|---|
| ověřovací mód (kód 0, bez POK, nic se neeviduje) | OK |
| události vznikly v transakcích operací (prodej, poukaz s urceno_cerp_zuct, čerpání s cerp_zuct, vratka, volná platba; dar a platba na dálku nic) | OK |
| ztracená odpověď → opakování (nové UUID, prvni_zaslani=false, stejná tržba) → POK (test, -ff) | OK |
| událost 1 (2026-000001, celk 1000.00, urceno -, cerp -) | OK |
| událost 2 (2026-000002, celk 1000.00, urceno 1000.00, cerp -) | OK |
| událost 3 (2026-000003, celk 1500.00, urceno -, cerp 1000.00) | OK |
| událost 4 (2026-000004, celk -1000.00, urceno -, cerp -) | OK |
| událost 5 (2026-000005, celk 500.00, urceno 500.00, cerp -) | OK |
| událost 6 (2026-000006, celk 1000.00, urceno 1000.00, cerp -) | OK |
| událost 7 (2026-000007, celk 800.00, urceno -, cerp 800.00) | OK |
| potvrzené události se znovu neodesílají | OK |
| okamžité odeslání z požadavku: prodej uložen a odpověď nese POK (test) | OK |

Výsledek skriptu: PROŠLO

Prohlížečový scénář `eet` (včetně kontroly, že POK není na zákaznické účtence): OK.
