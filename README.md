# saltcorn-hibiscus 1.0.0 – Betriebshandbuch

Übergabe freigegebener Zahlungsanweisungen an die Onlinebanking-Software Hibiscus (Jameica). Das Plugin bildet Zahlungsläufe je Firma und Belastungskonto und übergibt sie entweder als SEPA-Datei (pain.001) zum Import oder per XML-RPC als ungesendeten Sammelauftrag. Das Senden an die Bank erfolgt immer in Hibiscus durch einen Menschen.

## Funktionsumfang

- Annahme von Zahlungsanweisungen (PaymentInstruction v1) von `saltcorn-invoicedesk` (serverseitig in derselben Instanz) und von externen Quellen per HTTP-API.
- Feste Kontovorgabe je Firma über Kontoprofile (Revisionen, Bestätigung durch zweite Person); die Quelle kann das Belastungskonto nicht wählen.
- Zahlungsläufe mit Termin, Kontrollsumme, optionaler Laufbestätigung durch zweite Person, parallele Reservierung ausgeschlossen.
- Dateimodus: pain.001.001.03 oder pain.001.001.09, Datei bytegleich wieder abrufbar (SHA-256 im Protokoll).
- RPC-Modus: `hibiscus.xmlrpc.sepasammelueberweisung.create` legt den Sammelauftrag ungesendet an; hängt die Antwort, wird der Lauf `unklar` und nie automatisch wiederholt; Klärung nur mit Nachweis.
- Umsatzabgleich über End-to-End-Referenz (EREF) aus Hibiscus-Umsätzen oder manuelle Umsatzerfassung; Rückmeldung an die Quelle (`booked`).

## Voraussetzungen

- Saltcorn ≥ 1.6 (getestet 1.6.4), PostgreSQL, Standardcontainer ohne Zusatzpakete.
- Umgebungsvariablen: `INVOICEDESK_SECRET_KEY` (gleicher Wert wie in saltcorn-invoicedesk, ≥ 32 Zeichen; verschlüsselt Master-Passwort und Tokens), `TZ=Europe/Berlin`.
- Für den RPC-Modus: Jameica/Hibiscus mit aktiviertem XML-RPC-Plugin, erreichbar per HTTPS (z. B. `https://<host>:8080/xmlrpc/`), Master-Passwort. Selbstsigniertes Jameica-Zertifikat: CA-Zertifikat im Zielprofil hinterlegen.
- Stammdaten (`org_*`) werden gemeinsam mit saltcorn-invoicedesk genutzt; das Plugin funktioniert auch allein (Stammdatenpflege unter `/hibiscus/stammdaten`).

## Installation über die Modulverwaltung

Saltcorn → Einstellungen → Module → „Plugin hinzufügen“, Quelle `local` (z. B. `/opt/plugins/saltcorn-hibiscus`), `git` oder `npm` (`saltcorn-hibiscus`, erst nach Veröffentlichung). Tabellen `hib_*` werden beim Laden angelegt.

## Einrichtung

Seiten unter `/hibiscus/…`.

1. Stammdaten: eigene Firma und eigenes Bankkonto anlegen und von einer zweiten Person bestätigen lassen (Stammdaten → Bankverbindungen).
2. Ziele & Kontoprofile (`/hibiscus/profile`, admin):
   - Hibiscus-Zielprofil: Schlüssel, Umgebung `Test` oder `Produktion`, XML-RPC-URL (leer = nur Dateimodus, Produktion nur HTTPS), Benutzer, Master-Passwort, Zertifikat prüfen, optional CA-Zertifikat, Timeout, `xmlrpc.supports.null`. „Verbindung/Konten testen“ zeigt die Hibiscus-Konto-IDs.
   - RPC-Abnahme: Für Produktivziele ist der RPC-Modus erst nach dokumentierter Abnahme möglich (Testauftrag angelegt, blieb ungesendet, keine automatische Synchronisation sendet Aufträge). Neues Passwort setzt die Abnahme zurück.
   - Kontoprofil-Revision: eigenes bestätigtes Konto (bestimmt die Firma), Ziel, Modus `Datei` oder `RPC`, SEPA-Profil, Hibiscus-Konto-ID (Pflicht bei RPC), Laufbestätigung durch zweite Person. Jede Revision muss von einer zweiten Person bestätigt werden, bevor sie gilt.
   - Hintergrundjob: „Trigger anlegen/prüfen“ legt `Hibiscus Wartung` („Often“) an.
3. Quellen (`/hibiscus/quellen`): Quelle anlegen (z. B. `invoicedesk`), Token erzeugen (wird nur einmal angezeigt), Quellrecht je Firma und Konto freischalten. Das Token in saltcorn-invoicedesk → Einstellungen → Übergabe eintragen.

## Rechte

| Recht (je Firma) | Darf |
|---|---|
| Zahlungslauf | Anweisungen sehen, Läufe bilden und bestätigen, Datei erzeugen/abrufen, RPC-Übergabe, Umsatzabgleich, Klärung, Abbruch |
| Zahlungsprofil-Admin | Kontoprofile der Firma anlegen und bestätigen (nicht die eigene Revision) |
| Revision (lesend) | Anweisungen, Läufe und Protokoll lesen |

Zielprofile, Quellen und Trigger verwaltet die Saltcorn-Rolle admin.

## Ablauf eines Zahlungslaufs

1. Anweisungen (`/hibiscus/anweisungen`): angenommene Anweisungen je Firma; unzulässige lassen sich mit Grund zurückweisen.
2. Lauf bilden: Auswahl, Termin (Vorschlag: frühester Wunschtermin ab heute). Liegt ein Wunschtermin nach dem Lauftermin, muss die vorzeitige Ausführung ausdrücklich bestätigt werden (wird protokolliert).
3. Bestätigen mit Kontrollangaben (Anzahl und Summe); ist im Kontoprofil die Laufbestätigung durch eine zweite Person gesetzt, darf nicht die Person bestätigen, die den Lauf gebildet hat. Danach:
   - Datei: pain.001 erzeugen und herunterladen, in Hibiscus importieren, dort prüfen und senden.
   - RPC: Sammelauftrag in Hibiscus anlegen; in Hibiscus prüfen und senden.
4. Status `unklar`: in Hibiscus nachsehen, ob der Auftrag existiert, dann mit Nachweis klären (angelegt oder nicht angelegt). Keine automatische Wiederholung.
5. Umsatzabgleich: aus Hibiscus (RPC) oder manuell je Position; Status geht als `booked` an die Quelle zurück.
6. Abbrechen (mit Begründung) ist nur im Zustand Entwurf oder bestätigt möglich; die Anweisungen werden wieder frei.

## API für externe Quellen

Basis: `/hibiscus/api/v1`, Authentifizierung `Authorization: Bearer <Token>` oder `X-Hibiscus-Token`, kein CSRF.

| Methode | Pfad | Zweck |
|---|---|---|
| POST | `/instructions` | Anweisung einreichen |
| GET | `/instructions/{source}/{obligation}/{revision}` | Status abfragen |
| POST | `/instructions/{source}/{obligation}/{revision}/revoke` | widerrufen (nur vor Export) |

Felder (JSON): `schema_version` = 1, `source_id`, `obligation_id` (≤ 64, `A-Z a-z 0-9 . _ : / -`), `revision` (Ganzzahl ≥ 1), `company_key`, optional `debtor_account_key` (muss der festen Kontovorgabe entsprechen), `creditor_name` (≤ 70), `creditor_iban`, optional `creditor_bic`, `amount` (Zeichenfolge, z. B. `"119.00"`), `currency` = `EUR`, `remittance` (≤ 140), `requested_date` (JJJJ-MM-TT, nicht in der Vergangenheit), `approval_ref`, `approved_at` (ISO-Zeitpunkt, Pflicht).

Antwort: `{ "receipt_id": "...", "status": "accepted|reserved|exported|handed_over|unclear|booked|revoked|rejected" }`, bei identischer Wiederholung zusätzlich `"duplicate": true`.

| Fehler | HTTP | Bedeutung |
|---|---|---|
| `not_authorized` | 403 | Token/Quelle, Firma, Kontoprofil oder Quellrecht unzulässig |
| `invalid_instruction` | 422 | Feldprüfung fehlgeschlagen |
| `unsupported_version` | 400 | `schema_version` ≠ 1 |
| `revision_conflict` | 409 | gleiche Revision mit anderem Inhalt oder ältere Revision noch aktiv |
| `already_exported` | 409 | bereits exportiert/übergeben |
| `temporarily_unavailable` | 503 | interner Fehler, später erneut versuchen |

## Betrieb

- Trigger `Hibiscus Wartung` („Often“): hängende Übergaben (`uebergabe_laeuft` über Timeout) werden `unklar`, übergebene RPC-Läufe werden mit Umsätzen abgeglichen.
- Protokoll `/hibiscus/protokoll`: jede Übergabe mit Korrelation, Anfrage-Hash und Ergebnis.
- Das Plugin speichert keine PIN/TAN und sendet nichts an Banken.

## Abweichungen vom Konzept 2.3

- Kontoprofiländerungen benötigen die Bestätigung einer zweiten Person.
- Zusätzlich zur serverseitigen Schnittstelle gibt es eine HTTP-API für externe Quellen.
- Vorzeitige Ausführung vor dem Wunschtermin muss ausdrücklich bestätigt werden.
