# saltcorn-hibiscus 2.1.0

Saltcorn-Plugin für die Übergabe von Überweisungen an die Onlinebanking-Software Hibiscus (Jameica). Zahlungsaufträge entstehen aus beliebigen Saltcorn-Tabellen per Trigger, werden je Belastungskonto zu Zahlungsläufen gebündelt, im Vier-Augen-Prinzip freigegeben und als ungesendeter Sammelauftrag (XML-RPC) oder als SEPA-Datei (pain.001) an Hibiscus übergeben. Das Senden an die Bank erfolgt immer in Hibiscus. Der Umsatzabgleich erkennt die Ausführung und meldet sie an die Quelltabelle zurück.

Wie saltcorn-invoicedesk legt das Plugin normale Saltcorn-Tabellen, Ansichten, Seiten und einen Trigger an, die im Builder anpassbar sind.

## Struktur

- Tabellen: `hibiscus_konto` (Belastungskonto, Schlüssel = z. B. Firmenkürzel, Modus XML-RPC oder SEPA-Datei, Vier-Augen), `hibiscus_berechtigung` (Benutzergruppe: Person ↔ Konto mit Recht „Ansehen“, „Lauf erstellen“, „Lauf freigeben“), `hibiscus_lauf`, `hibiscus_auftrag`, `hibiscus_protokoll`
- Seiten: `zahlungsverkehr`, `hibiscus_einrichtung`; Menü „Zahlungsverkehr“
- Trigger: „Hibiscus Umsatzabgleich“ (stündlich)

## Aktionen

| Aktion | Zweck |
|---|---|
| `hibiscus_auftrag_vormerken` | Insert-/Update-Trigger einer Quelltabelle: Auftrag aus Formeln (Bedingung, Konto-Schlüssel, Name, IBAN, BIC, Betrag, Zweck, Termin, Referenz, Rückmeldefelder) vormerken |
| `hibiscus_lauf_bilden` | vorgemerkte Aufträge eines Kontos bis Termin + n Tage bündeln |
| `hibiscus_lauf_freigeben` | Freigabe mit Summenprüfung; bei Vier-Augen nicht durch die Person, die den Lauf gebildet hat |
| `hibiscus_lauf_uebertragen` | XML-RPC `sepasammelueberweisung.create` oder SEPA-Datei erzeugen |
| `hibiscus_lauf_klaeren` | unklaren Ausgang nach Prüfung in Hibiscus dokumentiert abschließen |
| `hibiscus_lauf_abbrechen`, `hibiscus_auftrag_stornieren` | Abbruch bzw. Storno mit Rückmeldung |
| `hibiscus_umsatz_abgleich`, `hibiscus_konten_abgleichen`, `hibiscus_verbindung_testen`, `hibiscus_einrichten` | Betrieb |

Geschützter Download der SEPA-Dateien: `/hibiscus/sepa?f=…` (nur mit Berechtigung für das Konto).

## Installation

Über Einstellungen → Module (Quelle `local`, `git` oder nach Veröffentlichung `npm`). Mit saltcorn-invoicedesk: nach diesem installieren; der Trigger „InvoiceDesk Zahlung an Hibiscus“ wird dann automatisch ergänzt. Konfiguration (XML-RPC-Adresse, Benutzer, Master-Passwort – verschlüsselt gespeichert –, TLS-Prüfung, CA-Zertifikat, Zeitlimit, SEPA-Format, Rückmeldewerte) unter Einstellungen → Module → saltcorn-hibiscus. Details: Betriebshandbuch.

Lizenz: MIT

## Änderungen

- 2.1.0: Deutsches Zahlenformat (Feldansicht `hibiscus_betrag`), Ansichten für alle angemeldeten Saltcorn-Rollen (Rechte weiterhin je Konto über `hibiscus_berechtigung`), Personen mit Anzeigename statt E-Mail, Speichern der Einrichtung führt zur Hibiscus-Einrichtung bzw. Laufakte zurück.
- 2.0.1: Bearbeiten-/Anzeige-Ansichten ohne Spaltenliste (Fehler „reading 'map'“) werden beim Start aus dem gespeicherten Layout repariert; Layoutanpassungen bleiben erhalten.
