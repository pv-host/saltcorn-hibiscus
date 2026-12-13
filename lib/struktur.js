"use strict";
// Native Saltcorn-Struktur von saltcorn-hibiscus (nur Ergaenzung fehlender Objekte)
const { L, listConfig, showConfig, editConfig, einheitlicheListe } = require("./aufbau");
const S = (name, label, x = {}) => ({ name, label, type: "String", ...x });
const opt = (name, label, options, x = {}) => S(name, label, { attributes: { options }, ...x });
// Anzeige von Verweisen in Auswahllisten (statt der ID)
const ANZEIGE = { users: "anzeige", firma: "kuerzel", lieferant: "name", beleg: "eingangsnummer", postfach: "bezeichnung", freigaberegel: "bezeichnung", hibiscus_konto: "bezeichnung", hibiscus_lauf: "laufnummer" };
const K = (name, label, ref, x = {}) => ({ name, label, type: `Key to ${ref}`, ...(ref === "users" ? { summary_alt: "email" } : {}), ...x, attributes: { ...(ANZEIGE[ref] ? { summary_field: ANZEIGE[ref] } : {}), ...(x.attributes || {}) } });
const D = (name, label, day = true) => ({ name, label, type: "Date", attributes: day ? { day_only: true } : {} });
const F = (name, label) => ({ name, label, type: "Float", attributes: { decimal_places: 2 } });
const I = (name, label) => ({ name, label, type: "Integer" });
const B = (name, label, x = {}) => ({ name, label, type: "Bool", ...x });
// Sichtbarkeit je Konto; deaktivierte Berechtigungen zählen nicht (ownership_alt: Formel bis 2.1.0, wird ersetzt, solange unverändert)
const KONTO = (f) => `user.hibiscus_berechtigung_by_benutzer.some(g=>g.aktiv!==false&&g.konto===${f})`;
const KONTO_ALT = (f) => `user.hibiscus_berechtigung_by_benutzer.map(g=>g.konto).includes(${f})`;

// Personen: Anzeigefelder in der Saltcorn-Benutzertabelle (identisch in saltcorn-invoicedesk und saltcorn-hibiscus)
const PERSON_ANZEIGE = '((anzeigevorname || "") + " " + (anzeigename || "")).trim() || email';
const PERSONEN_TABELLE = { name: "users", fields: [S("anzeigevorname", "Anzeigevorname"), S("anzeigename", "Anzeigename"), S("sign", "Sign (Kürzel)"),
  S("anzeige", "Anzeige", { calculated: true, stored: true, expression: PERSON_ANZEIGE, description: "Vorname Name, ersatzweise E-Mail – wird in Listen und Auswahlfeldern angezeigt" })] };
const tables = [
  PERSONEN_TABELLE,
  { name: "hibiscus_konto", description: "Auftraggeberkonten in Hibiscus", min_role_read: 1, min_role_write: 1, ownership_formula: KONTO("id"), ownership_alt: KONTO_ALT("id"),
    fields: [S("bezeichnung", "Bezeichnung", { required: true }), S("schluessel", "Zuordnungsschlüssel", { required: true, is_unique: true, description: "Wert der Konto-Formel der Quelle, z. B. Firmenkürzel" }),
      S("kontoinhaber", "Kontoinhaber"), S("iban", "IBAN"), S("bic", "BIC"), S("hibiscus_id", "Hibiscus-Konto-ID"), opt("modus", "Übergabe", "XML-RPC,SEPA-Datei", { default: "XML-RPC" }),
      B("vier_augen", "Vier-Augen-Freigabe der Läufe", { default: true }), B("aktiv", "Aktiv", { default: true })] },
  { name: "hibiscus_berechtigung", description: "Rechte je Person und Konto (Benutzergruppe)", min_role_read: 1, min_role_write: 1, is_user_group: true,
    fields: [K("benutzer", "Person", "users", { required: true }), K("konto", "Konto", "hibiscus_konto", { required: true }), opt("recht", "Recht", "Ansehen,Lauf erstellen,Lauf freigeben", { required: true }), B("aktiv", "Aktiv", { default: true })] },
  { name: "hibiscus_lauf", description: "Sammelüberweisungen (Zahlungsläufe)", min_role_read: 1, min_role_write: 1, ownership_formula: KONTO("konto"), ownership_alt: KONTO_ALT("konto"),
    fields: [S("laufnummer", "Laufnummer", { is_unique: true }), K("konto", "Konto", "hibiscus_konto"), D("termin", "Ausführungstermin"), I("anzahl", "Anzahl"), F("summe", "Summe"),
      opt("status", "Status", "Entwurf,Freigegeben,Übertragung läuft,Übertragen,Unklar,Abgeschlossen,Abgebrochen", { default: "Entwurf" }),
      K("erstellt_von", "Erstellt von", "users"), D("erstellt_am", "Erstellt am", false), K("freigegeben_von", "Freigegeben von", "users"), D("freigegeben_am", "Freigegeben am", false),
      D("uebertragen_am", "Übertragen am", false), S("hibiscus_ref", "Hibiscus-Referenz"), { name: "sepa_datei", label: "SEPA-Datei", type: "File", attributes: { min_role_read: 1, folder: "/hibiscus/sepa" } },
      S("fehler", "Fehler"), S("klaerung", "Klärungsnachweis")] },
  { name: "hibiscus_auftrag", description: "Einzelüberweisungen aus Quelltabellen", min_role_read: 1, min_role_write: 1, ownership_formula: KONTO("konto"), ownership_alt: KONTO_ALT("konto"),
    fields: [K("konto", "Konto", "hibiscus_konto"), S("empfaenger_name", "Empfänger"), S("iban", "IBAN"), S("bic", "BIC"), F("betrag", "Betrag"), S("verwendungszweck", "Verwendungszweck"),
      D("termin", "Wunschtermin"), S("referenz", "Referenz"), S("quelle_tabelle", "Quelltabelle"), I("quelle_id", "Quell-ID"), S("status_feld", "Rückmeldefeld Status"), S("datum_feld", "Rückmeldefeld Datum"),
      opt("status", "Status", "vorgemerkt,im Lauf,übertragen,ausgeführt,unklar,storniert", { default: "vorgemerkt" }), K("lauf", "Lauf", "hibiscus_lauf"), S("end_to_end_id", "End-to-End-ID"),
      S("fehler", "Fehler"), D("angelegt_am", "Angelegt am", false), D("ausgefuehrt_am", "Ausgeführt am")] },
  { name: "hibiscus_protokoll", description: "Verlauf der Übergaben", min_role_read: 1, min_role_write: 1, ownership_formula: KONTO("konto"), ownership_alt: KONTO_ALT("konto"),
    fields: [K("konto", "Konto", "hibiscus_konto"), K("lauf", "Lauf", "hibiscus_lauf"), K("auftrag", "Auftrag", "hibiscus_auftrag"), D("zeit", "Zeit", false), K("benutzer", "Person", "users"), S("ereignis", "Ereignis"), S("details", "Details")] },
];
// Alle angemeldeten Benutzer (jede Saltcorn-Rolle außer „public“); Rechte je Konto aus hibiscus_berechtigung
const ALLE = 99;
const NACH = (page) => ({ destination_type: "Page", page_when_done: page });
const BT = "hibiscus_betrag"; // Betrag deutsch 1.234,56
const col = (label, seg, x = {}) => ({ label, seg, ...x });
const MITTE = { ausr: "Center" }, RECHTS = { ausr: "Right" };
const SIG = require("./signaturen.json"); // Spaltensignaturen der Plugin-Ansichten bis 2.1.0 (Umstellung auf das einheitliche Layout)
const er = (label, f, fv = "edit") => L.row(label, L.field(f, fv));
const sr = (label, f, fv = "as_text") => L.row(label, L.field(f, fv));
const save = (label = "Speichern") => L.action("Save", { label, size: "" });
const knoepfe = (loeschen = false) => loeschen
  ? L.besides([save(), L.action("Delete", { label: "Löschen", style: "btn-outline-danger", size: "", confirm: true, showIf: "!!id" })], [6, 6], ["start", "end"]) : save();
const views = [
  { name: "hibiscus_konto_liste", table: "hibiscus_konto", viewtemplate: "List", min_role: ALLE, ersetzen_sig: SIG.hibiscus_konto_liste, configuration: einheitlicheListe({
    daten: [col("Bezeichnung", L.field("bezeichnung")), col("Schlüssel", L.field("schluessel")), col("IBAN", L.field("iban")), col("Hibiscus-ID", L.field("hibiscus_id")), col("Übergabe", L.field("modus")),
      col("Vier Augen", L.field("vier_augen", "show"), MITTE)],
    aktionen: [L.action("hibiscus_lauf_bilden", { label: "Zahlungslauf bilden", configuration: { tage_voraus: 3 } })],
    aktiv: "aktiv", bearbeiten: "hibiscus_konto_bearbeiten", neu: { view: "hibiscus_konto_bearbeiten", label: "Neues Konto" } }) },
  { name: "hibiscus_konto_bearbeiten", table: "hibiscus_konto", viewtemplate: "Edit", min_role: 1, popup: "Konto bearbeiten", configuration: editConfig(L.above(
    er("Bezeichnung", "bezeichnung"), er("Zuordnungsschlüssel", "schluessel"), er("Kontoinhaber", "kontoinhaber"), er("IBAN", "iban"), er("BIC", "bic"), er("Hibiscus-Konto-ID", "hibiscus_id"),
    er("Übergabe", "modus"), er("Vier-Augen-Freigabe", "vier_augen"), er("Aktiv", "aktiv"), L.text("Die Hibiscus-Konto-ID kann über „Konten aus Hibiscus abgleichen“ anhand der IBAN gesetzt werden.", "small text-muted"), knoepfe()), NACH("hibiscus_einrichtung")) },
  { name: "hibiscus_berechtigung_liste", table: "hibiscus_berechtigung", viewtemplate: "List", min_role: 1, ersetzen_sig: SIG.hibiscus_berechtigung_liste, configuration: einheitlicheListe({
    daten: [col("Person", L.join("benutzer.anzeige")), col("Konto", L.join("konto.bezeichnung")), col("Recht", L.field("recht"))],
    aktiv: "aktiv", bearbeiten: "hibiscus_berechtigung_bearbeiten", neu: { view: "hibiscus_berechtigung_bearbeiten", label: "Neue Berechtigung" } }) },
  { name: "hibiscus_berechtigung_bearbeiten", table: "hibiscus_berechtigung", viewtemplate: "Edit", min_role: 1, popup: "Berechtigung bearbeiten", ersetzen_sig: SIG.hibiscus_berechtigung_bearbeiten, configuration: editConfig(L.above(
    L.row("Person", L.field("benutzer", "select")), L.row("Konto", L.field("konto", "select")), er("Recht", "recht"), er("Aktiv", "aktiv"), knoepfe(true)), NACH("hibiscus_einrichtung")) },
  { name: "hibiscus_auftrag_liste", table: "hibiscus_auftrag", viewtemplate: "List", min_role: ALLE, configuration: listConfig([
    col("Konto", L.join("konto.bezeichnung")), col("Empfänger", L.field("empfaenger_name")), col("IBAN", L.field("iban")), col("Betrag", L.field("betrag", BT)), col("Zweck", L.field("verwendungszweck")),
    col("Termin", L.field("termin", "show")), col("Referenz", L.field("referenz")), col("Status", L.field("status")), col("Lauf", L.join("lauf.laufnummer")), col("Fehler", L.field("fehler")),
  ], { _order_field: "id", _descending: true }) },
  { name: "hibiscus_auftrag_offen", table: "hibiscus_auftrag", viewtemplate: "List", min_role: ALLE, ersetzen_sig: SIG.hibiscus_auftrag_offen, configuration: einheitlicheListe({
    daten: [col("Konto", L.join("konto.bezeichnung")), col("Empfänger", L.field("empfaenger_name")), col("IBAN", L.field("iban")), col("Betrag", L.field("betrag", BT), RECHTS), col("Zweck", L.field("verwendungszweck")),
      col("Termin", L.field("termin", "show")), col("Referenz", L.field("referenz"))],
    aktionen: [L.action("hibiscus_auftrag_stornieren", { label: "Stornieren", style: "btn-outline-danger", confirm: true })], state: { _order_field: "termin", include_fml: "status === \"vorgemerkt\"" } }) },
  { name: "hibiscus_lauf_liste", table: "hibiscus_lauf", viewtemplate: "List", min_role: ALLE, ersetzen_sig: SIG.hibiscus_lauf_liste, configuration: einheitlicheListe({
    daten: [col("Laufnummer", L.field("laufnummer")), col("Konto", L.join("konto.bezeichnung")), col("Termin", L.field("termin", "show")), col("Anzahl", L.field("anzahl"), MITTE), col("Summe", L.field("summe", BT), RECHTS),
      col("Status", L.field("status")), col("Erstellt von", L.join("erstellt_von.anzeige")), col("Freigegeben von", L.join("freigegeben_von.anzeige"))],
    oeffnen: { view: "Own:hibiscus_lauf_akte", label: "Öffnen" }, state: { _order_field: "id", _descending: true } }) },
  { name: "hibiscus_lauf_positionen", table: "hibiscus_auftrag", viewtemplate: "List", min_role: ALLE, configuration: listConfig([
    col("End-to-End-ID", L.field("end_to_end_id")), col("Empfänger", L.field("empfaenger_name")), col("IBAN", L.field("iban")), col("Betrag", L.field("betrag", BT)), col("Zweck", L.field("verwendungszweck")),
    col("Status", L.field("status")), col("Ausgeführt", L.field("ausgefuehrt_am", "show"))], { _order_field: "id" }) },
  { name: "hibiscus_protokoll_liste", table: "hibiscus_protokoll", viewtemplate: "List", min_role: ALLE, configuration: listConfig([
    col("Zeit", L.field("zeit", "show")), col("Person", L.join("benutzer.anzeige")), col("Ereignis", L.field("ereignis")), col("Details", L.field("details"))], { _order_field: "id" }) },
  { name: "hibiscus_lauf_klaerung", table: "hibiscus_lauf", viewtemplate: "Edit", min_role: ALLE, popup: "Klärung dokumentieren", configuration: editConfig(L.above(
    L.row("Klärungsnachweis", L.field("klaerung", "textarea")), L.text("Abgleich in Hibiscus dokumentieren (Konto, Laufnummer, Anzahl, Summe), danach in der Laufakte das Ergebnis wählen.", "small text-muted"), save()), { destination_type: "URL formula", dest_url_formula: '"/view/hibiscus_lauf_akte?id=" + id' }) },
  { name: "hibiscus_lauf_akte", table: "hibiscus_lauf", viewtemplate: "Show", min_role: ALLE, configuration: showConfig(L.above(
    sr("Laufnummer", "laufnummer"), L.row("Konto", L.join("konto.bezeichnung")), sr("Termin", "termin", "show"), sr("Anzahl", "anzahl"), sr("Summe", "summe", BT), sr("Status", "status"),
    L.row("Erstellt von", L.join("erstellt_von.anzeige")), L.row("Freigegeben von", L.join("freigegeben_von.anzeige")), sr("Übertragen am", "uebertragen_am", "show"), sr("Hibiscus-Referenz", "hibiscus_ref"),
    sr("Fehler", "fehler"), sr("Klärung", "klaerung"), L.row("SEPA-Datei", L.field("sepa_datei", "hibiscus_download")),
    L.action("hibiscus_lauf_freigeben", { label: "Lauf freigeben", style: "btn-success", confirm: true }), L.action("hibiscus_lauf_uebertragen", { label: "An Hibiscus übertragen", confirm: true }),
    L.action("hibiscus_lauf_abbrechen", { label: "Lauf abbrechen", style: "btn-outline-danger", confirm: true }), L.link("Own:hibiscus_lauf_klaerung", "Klärung dokumentieren", { popup: true }),
    L.action("hibiscus_lauf_klaeren", { label: "Unklar: Auftrag ist in Hibiscus vorhanden", style: "btn-outline-warning", confirm: true, configuration: { ergebnis: "vorhanden" } }),
    L.action("hibiscus_lauf_klaeren", { label: "Unklar: kein Auftrag in Hibiscus", style: "btn-outline-warning", confirm: true, configuration: { ergebnis: "nicht vorhanden" } }),
    L.card("Positionen", L.embed("ChildList:hibiscus_lauf_positionen.hibiscus_auftrag.lauf")), L.card("Verlauf", L.embed("ChildList:hibiscus_protokoll_liste.hibiscus_protokoll.lauf")))) },
];
const pages = [
  { name: "zahlungsverkehr", title: "Zahlungsverkehr (Hibiscus)", min_role: ALLE, layout: L.above(
    L.card("Konten", L.embed("hibiscus_konto_liste")), L.card("Zahlungsläufe", L.embed("hibiscus_lauf_liste")), L.card("Vorgemerkte Aufträge (noch in keinem Lauf)", L.embed("hibiscus_auftrag_offen")), L.card("Alle Aufträge", L.embed("hibiscus_auftrag_liste"))) },
  { name: "hibiscus_einrichtung", title: "Hibiscus-Einrichtung", min_role: 1, layout: L.above(
    L.card("Verbindung", L.above(L.text("Verbindungsdaten in der Modulverwaltung (saltcorn-hibiscus › Konfigurieren). Die Einrichtung ergänzt nur fehlende Objekte."),
      L.action("hibiscus_einrichten", { label: "Einrichtung prüfen und ergänzen", minRole: 1 }), L.action("hibiscus_verbindung_testen", { label: "Verbindung testen", style: "btn-outline-secondary", minRole: 1 }),
      L.action("hibiscus_konten_abgleichen", { label: "Konten aus Hibiscus abgleichen", style: "btn-outline-secondary", minRole: 1 }),
      L.action("hibiscus_umsatz_abgleich", { label: "Umsatzabgleich jetzt", style: "btn-outline-secondary", minRole: 1 }))),
    L.card("Berechtigungen", L.embed("hibiscus_berechtigung_liste"))) },
];
const triggers = [{ name: "Hibiscus Umsatzabgleich", action: "hibiscus_umsatz_abgleich", when_trigger: "Hourly", configuration: {}, description: "Ausgeführte Überweisungen anhand der Kontoumsätze erkennen und an die Quelle melden" }];
const menu = [{ label: "Zahlungsverkehr", type: "Header", min_role: ALLE, location: "Standard", subitems: [
  { label: "Läufe und Aufträge", type: "Page", pagename: "zahlungsverkehr", min_role: ALLE }, { label: "Hibiscus-Einrichtung", type: "Page", pagename: "hibiscus_einrichtung", min_role: 1 }] }];
module.exports = { spec: { tables, views, pages, triggers, menu } };
