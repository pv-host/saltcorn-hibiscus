"use strict";
// saltcorn-hibiscus 2.0: Zahlungsauftraege aus beliebigen Saltcorn-Tabellen als Sammelueberweisung an Hibiscus.
// Native Saltcorn-Struktur (Tabellen hibiscus_*, Ansichten, Seiten, Trigger) – erweiterbar ueber den Saltcorn-Builder.
const Workflow = require("@saltcorn/data/models/workflow");
const Form = require("@saltcorn/data/models/form");
const File = require("@saltcorn/data/models/file");
const Table = require("@saltcorn/data/models/table");
const db = require("@saltcorn/data/db");
const { getState } = require("@saltcorn/data/db/state");
const { eval_expression } = require("@saltcorn/data/models/expression");
const aufbau = require("./lib/aufbau");
const { spec } = require("./lib/struktur");
const rpc = require("./lib/xmlrpc");
const { painXml } = require("./lib/sepa");
const { encrypt, decrypt } = require("./lib/geheim");
const { normIban, validIban, validBic } = require("./lib/iban");
const { toCents, fromCents, fmtDe } = require("./lib/money");

const VERSION = require("./package.json").version;
let CFG = {};

// ---------- Konfiguration (Modulverwaltung) ----------
const configuration_workflow = () => new Workflow({
  onDone: (ctx) => {
    const out = { ...ctx };
    if (out.passwort) out.passwort_enc = encrypt(out.passwort);
    delete out.passwort;
    return out;
  },
  steps: [{
    name: "Hibiscus-Verbindung",
    form: () => new Form({
      labelCols: 3,
      blurb: "XML-RPC-Zugang des Hibiscus-Payment-Servers (Jameica). Das Passwort wird verschlüsselt gespeichert; leer lassen, um das bisherige zu behalten.",
      fields: [
        { name: "url", label: "XML-RPC-Adresse", type: "String", sublabel: "z. B. https://hibiscus.intern:8080/xmlrpc" },
        { name: "benutzer", label: "Benutzer", type: "String", default: "admin" },
        { name: "passwort", label: "Master-Passwort", type: "String", fieldview: "password", sublabel: "nur bei Änderung eingeben" },
        { name: "tls_pruefen", label: "TLS-Zertifikat prüfen", type: "Bool", default: true },
        { name: "ca_pem", label: "CA-/Serverzertifikat (PEM)", type: "String", fieldview: "textarea", sublabel: "für selbst signierte Jameica-Zertifikate" },
        { name: "timeout_s", label: "Zeitlimit (Sekunden)", type: "Integer", default: 30 },
        { name: "null_support", label: "Hibiscus: xmlrpc.supports.null = true", type: "Bool", default: false, sublabel: "Hibiscus-Standard ist true. Empfohlen: in Hibiscus xmlrpc.supports.null=false setzen (cfg/de.willuhn.jameica.hbci.xmlrpc.Plugin.properties) und hier aus lassen – dann liefert Hibiscus die Auftrags-ID und Fehler als Fault." },
        { name: "pain_profil", label: "SEPA-Dateiformat", type: "String", attributes: { options: "pain.001.001.09,pain.001.001.03" }, default: "pain.001.001.09" },
        { name: "umsatz_tage", label: "Umsatzabgleich: Läufe der letzten Tage", type: "Integer", default: 60 },
        { name: "rueckmeldung", label: "Rückmeldewerte an die Quelle", type: "String", fieldview: "textarea",
          default: "vorgemerkt=vorgemerkt\nim Lauf=in Zahlungslauf\nübertragen=übertragen\nausgeführt=ausgeführt\nstorniert=storniert",
          sublabel: "Status des Auftrags = Wert, der in das Statusfeld der Quelltabelle geschrieben wird" },
      ],
    }),
  }],
});
const rpcCfg = () => {
  if (!CFG.url) throw new Error("Hibiscus-Verbindung nicht konfiguriert (Modulverwaltung › saltcorn-hibiscus)");
  return { url: CFG.url, user: CFG.benutzer || "admin", password: CFG.passwort_enc ? decrypt(CFG.passwort_enc) : "", tls_pruefen: CFG.tls_pruefen !== false, ca: CFG.ca_pem || undefined, timeout_s: CFG.timeout_s || 30 };
};
function rueckwert(status) {
  for (const z of String(CFG.rueckmeldung || "").split(/\r?\n/)) { const i = z.indexOf("="); if (i > 0 && z.slice(0, i).trim() === status) return z.slice(i + 1).trim(); }
  return { "im Lauf": "in Zahlungslauf" }[status] || status;
}

// ---------- Hilfen ----------
const T = (name) => { const t = Table.findOne({ name }); if (!t) throw new Error(`Tabelle ${name} fehlt – Hibiscus-Einrichtung ausführen`); return t; };
const idOf = (v) => (v && typeof v === "object" ? v.id : v);
// Datum als JJJJ-MM-TT (Europe/Berlin); versteht Date, ISO-Text und Saltcorn-PlainDate (Datumsfelder "nur Tag")
const ymd = (d) => {
  if (d == null || d === "") return null;
  if (typeof d === "object" && !(d instanceof Date) && "year" in d && "month" in d && "day" in d) return `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
  if (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  const x = new Date(d);
  return isNaN(x.getTime()) ? null : new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(x);
};
const deDate = (d) => { const [y, m, t] = ymd(d).split("-"); return `${t}.${m}.${y}`; };
const fromDe = (s) => { const m = /^(\d{2})\.(\d{2})\.(\d{4})/.exec(String(s || "")); return m ? `${m[3]}-${m[2]}-${m[1]}` : ymd(s); };
const fehler = (msg) => ({ error: msg });
const naechsterWerktag = (d) => { const x = new Date(`${ymd(d)}T12:00:00`); while ([0, 6].includes(x.getDay())) x.setDate(x.getDate() + 1); return ymd(x); };

async function protokoll(o) {
  try { await T("hibiscus_protokoll").insertRow({ konto: o.konto || null, lauf: o.lauf || null, auftrag: o.auftrag || null, zeit: new Date(), benutzer: o.benutzer || null,
    ereignis: String(o.ereignis).slice(0, 200), details: o.details ? String(o.details).slice(0, 2000) : null }); }
  catch (e) { getState().log(2, "hibiscus protokoll: " + e.message); }
}
// Rechte je Konto aus hibiscus_berechtigung (immer frisch aus der Datenbank)
async function hatRecht(user, kontoId, ...rechte) {
  if (!user || !user.id) return false;
  const rows = await T("hibiscus_berechtigung").getRows({ benutzer: user.id, konto: idOf(kontoId) });
  return rows.some((r) => r.aktiv !== false && rechte.includes(r.recht));
}
// Rueckmeldung an die Quelltabelle (z. B. beleg.zahlstatus / beleg.bezahlt_am)
async function rueckmelden(a, status, datum) {
  if (!a.quelle_tabelle || !a.quelle_id || !a.status_feld) return;
  try {
    const t = Table.findOne({ name: a.quelle_tabelle });
    if (!t) return;
    const upd = { [a.status_feld]: rueckwert(status) };
    if (datum && a.datum_feld) upd[a.datum_feld] = datum;
    const err = await t.updateRow(upd, a.quelle_id);
    if (typeof err === "string") await protokoll({ konto: idOf(a.konto), auftrag: a.id, lauf: idOf(a.lauf), ereignis: "Rückmeldung abgelehnt", details: err });
  } catch (e) { await protokoll({ konto: idOf(a.konto), auftrag: a.id, ereignis: "Rückmeldung fehlgeschlagen", details: e.message }); }
}
// Status nur wechseln, wenn der erwartete Ausgangsstatus noch gilt (Schutz gegen Doppelklick/Parallelaufruf)
async function statusWechsel(laufId, von, nach) {
  const schema = db.getTenantSchema();
  const r = await db.query(`update "${schema}"."hibiscus_lauf" set status=$1 where id=$2 and status = any($3::text[]) returning id`, [nach, laufId, [].concat(von)]);
  return r.rows.length === 1;
}
// Zeile mit eine Ebene aufgeloesten Schluesselfeldern fuer Formeln (z. B. lieferant.iban, empfaenger.kuerzel)
async function zeileMitBezuegen(table, row) {
  const ctx = { ...row };
  for (const f of table.getFields()) {
    if (!f.is_fkey || !f.reftable_name || row[f.name] == null || f.reftable_name === "users") continue;
    const rt = Table.findOne({ name: f.reftable_name });
    if (rt) ctx[f.name] = (await rt.getRow({ id: idOf(row[f.name]) })) || null;
  }
  return ctx;
}
const formel = (expr, ctx, user) => { if (!expr || !String(expr).trim()) return null; return eval_expression(String(expr), ctx, user, "saltcorn-hibiscus"); };
async function ordnerSicherstellen(folder) {
  const parts = String(folder).split("/").filter(Boolean); let cur = "";
  for (const p of parts) {
    const next = cur ? `${cur}/${p}` : p;
    // Existenz direkt im Dateispeicher pruefen (File.findOne protokolliert fehlende Ordner als Fehler)
    const dbm = require("@saltcorn/data/db");
    const basis = require("path").join(dbm.connectObj.file_store, dbm.getTenantSchema());
    const ex = require("fs").existsSync(require("path").join(basis, next));
    if (!ex) { try { await File.new_folder(p, cur || "/"); } catch (_) {} }
    cur = next;
  }
}
const positionen = (laufId) => T("hibiscus_auftrag").getRows({ lauf: laufId }, { orderBy: "id" });
const summe = (pos) => pos.reduce((s, p) => s + toCents(p.betrag), 0);

// ---------- Ablaufschritte ----------
async function vormerken({ table, row, configuration: c = {}, user }) {
  if (!table || !row || !row.id) return;
  const ctx = await zeileMitBezuegen(table, row);
  if (c.bedingung && !formel(c.bedingung, ctx, user)) return;
  const ta = T("hibiscus_auftrag");
  const da = (await ta.getRows({ quelle_tabelle: table.name, quelle_id: row.id })).find((a) => a.status !== "storniert");
  if (da) return;
  const schluessel = String(formel(c.konto, ctx, user) || "").trim();
  const konto = schluessel ? await T("hibiscus_konto").getRow({ schluessel }) : null;
  const auftrag = {
    empfaenger_name: String(formel(c.name, ctx, user) || "").trim().slice(0, 70),
    iban: normIban(formel(c.iban, ctx, user) || ""), bic: String(formel(c.bic, ctx, user) || "").replace(/\s/g, "").toUpperCase() || null,
    betrag: fromCents(toCents(formel(c.betrag, ctx, user))), verwendungszweck: String(formel(c.zweck, ctx, user) || "").trim().slice(0, 140),
    termin: ymd(formel(c.termin, ctx, user)) || null, referenz: String(formel(c.referenz, ctx, user) || row.id).slice(0, 100),
    quelle_tabelle: table.name, quelle_id: row.id, status_feld: c.status_feld || null, datum_feld: c.datum_feld || null,
  };
  const probleme = [];
  if (!konto) probleme.push(`kein Hibiscus-Konto mit Schlüssel „${schluessel}“`);
  else if (!konto.aktiv) probleme.push(`Konto ${konto.bezeichnung} ist inaktiv`);
  if (!auftrag.empfaenger_name) probleme.push("Empfängername fehlt");
  if (!validIban(auftrag.iban)) probleme.push("IBAN ungültig");
  if (auftrag.bic && !validBic(auftrag.bic)) probleme.push("BIC ungültig");
  if (!(toCents(auftrag.betrag) > 0)) probleme.push("Betrag muss größer 0 sein");
  if (probleme.length) {
    await protokoll({ konto: konto && konto.id, ereignis: `Auftrag nicht vorgemerkt (${table.name} ${auftrag.referenz})`, details: probleme.join("; ") });
    return fehler("Hibiscus: " + probleme.join("; "));
  }
  const id = await ta.insertRow({ ...auftrag, konto: konto.id, status: "vorgemerkt", angelegt_am: new Date() });
  await protokoll({ konto: konto.id, auftrag: id, benutzer: user && user.id, ereignis: `Auftrag vorgemerkt: ${auftrag.referenz}`, details: `${fmtDe(toCents(auftrag.betrag))} EUR an ${auftrag.empfaenger_name}` });
  await rueckmelden({ ...auftrag, id, konto: konto.id }, "vorgemerkt");
  return { notify: `Hibiscus-Auftrag vorgemerkt (${konto.bezeichnung})` };
}

async function laufBilden({ row, user, configuration: c = {} }) {
  const k = await T("hibiscus_konto").getRow({ id: row.id });
  if (!k) return fehler("Konto nicht gefunden");
  if (!(await hatRecht(user, k.id, "Lauf erstellen"))) return fehler("Kein Recht „Lauf erstellen“ für dieses Konto");
  if (!k.aktiv) return fehler("Konto ist inaktiv");
  if (!validIban(k.iban)) return fehler("Auftraggeber-IBAN des Kontos fehlt oder ist ungültig");
  if (k.modus !== "SEPA-Datei" && !k.hibiscus_id) return fehler("Hibiscus-Konto-ID fehlt – „Konten aus Hibiscus abgleichen“ ausführen");
  const bis = ymd(new Date(Date.now() + (Number(c.tage_voraus) || 0) * 864e5));
  const ta = T("hibiscus_auftrag");
  const pos = (await ta.getRows({ konto: k.id, status: "vorgemerkt" }, { orderBy: "id" })).filter((a) => !a.termin || ymd(a.termin) <= bis);
  if (!pos.length) return { notify: "Keine fälligen vorgemerkten Aufträge für dieses Konto" };
  const tl = T("hibiscus_lauf");
  const termin = naechsterWerktag(new Date());
  const lid = await tl.insertRow({ konto: k.id, termin, anzahl: pos.length, summe: fromCents(summe(pos)), status: "Entwurf", erstellt_von: user.id, erstellt_am: new Date() });
  const nr = `HIB-${termin.replace(/-/g, "")}-${String(lid).padStart(4, "0")}`;
  await tl.updateRow({ laufnummer: nr }, lid);
  let i = 0;
  for (const a of pos) {
    i++;
    await ta.updateRow({ lauf: lid, status: "im Lauf", end_to_end_id: `${nr}-${String(i).padStart(3, "0")}`, fehler: null }, a.id);
    await rueckmelden(a, "im Lauf");
  }
  await protokoll({ konto: k.id, lauf: lid, benutzer: user.id, ereignis: `Lauf ${nr} gebildet`, details: `${pos.length} Aufträge, ${fmtDe(summe(pos))} EUR, Termin ${deDate(termin)}` });
  return { notify: `Zahlungslauf ${nr} gebildet: ${pos.length} Aufträge, ${fmtDe(summe(pos))} EUR`, reload_page: true };
}

async function laufFreigeben({ row, user }) {
  const l = await T("hibiscus_lauf").getRow({ id: row.id });
  if (!l || l.status !== "Entwurf") return fehler("Nur Läufe im Status Entwurf können freigegeben werden");
  const k = await T("hibiscus_konto").getRow({ id: idOf(l.konto) });
  if (!(await hatRecht(user, k.id, "Lauf freigeben"))) return fehler("Kein Recht „Lauf freigeben“ für dieses Konto");
  if (k.vier_augen && idOf(l.erstellt_von) === user.id) return fehler("Vier-Augen-Prinzip: Freigabe durch eine andere Person als die Erstellerin bzw. den Ersteller");
  const pos = await positionen(l.id);
  if (pos.length !== l.anzahl || summe(pos) !== toCents(l.summe) || pos.some((p) => p.status !== "im Lauf")) return fehler("Lauf wurde nach der Bildung verändert – abbrechen und neu bilden");
  if (!(await statusWechsel(l.id, "Entwurf", "Freigegeben"))) return fehler("Status wurde zwischenzeitlich geändert");
  await T("hibiscus_lauf").updateRow({ freigegeben_von: user.id, freigegeben_am: new Date() }, l.id);
  await protokoll({ konto: k.id, lauf: l.id, benutzer: user.id, ereignis: `Lauf ${l.laufnummer} freigegeben` });
  return { notify: "Lauf freigegeben", reload_page: true };
}

async function laufUebertragen({ row, user }) {
  const tl = T("hibiscus_lauf"), ta = T("hibiscus_auftrag");
  const l = await tl.getRow({ id: row.id });
  if (!l) return fehler("Lauf nicht gefunden");
  if (l.status === "Unklar") return fehler("Übergabe unklar – erst in Hibiscus prüfen und Klärung dokumentieren");
  if (l.status !== "Freigegeben") return fehler("Nur freigegebene Läufe können übertragen werden");
  const k = await T("hibiscus_konto").getRow({ id: idOf(l.konto) });
  if (!(await hatRecht(user, k.id, "Lauf erstellen", "Lauf freigeben"))) return fehler("Kein Recht für dieses Konto");
  const pos = await positionen(l.id);
  if (pos.length !== l.anzahl || summe(pos) !== toCents(l.summe)) return fehler("Lauf wurde nach der Freigabe verändert – abbrechen und neu bilden");
  const termin = ymd(l.termin) < ymd(new Date()) ? naechsterWerktag(new Date()) : ymd(l.termin);
  if (!(await statusWechsel(l.id, "Freigegeben", "Übertragung läuft"))) return fehler("Lauf wird bereits übertragen");

  if (k.modus === "SEPA-Datei") {
    const xml = painXml(CFG.pain_profil || "pain.001.001.09", { lauf_key: l.laufnummer, termin, erstellt_am: new Date() }, { name: k.kontoinhaber || k.bezeichnung, iban: k.iban, bic: k.bic },
      pos.map((p) => ({ e2e: p.end_to_end_id, betrag: p.betrag, name: p.empfaenger_name, iban: p.iban, bic: p.bic, zweck: p.verwendungszweck })));
    await ordnerSicherstellen("/hibiscus/sepa");
    const f = await File.from_contents(`${l.laufnummer}_${k.schluessel}.xml`, "application/xml", Buffer.from(xml, "utf8"), user.id, 1, "/hibiscus/sepa");
    await tl.updateRow({ status: "Übertragen", termin, sepa_datei: f.path_to_serve, uebertragen_am: new Date(), fehler: null }, l.id);
    for (const p of pos) { await ta.updateRow({ status: "übertragen" }, p.id); await rueckmelden(p, "übertragen"); }
    await protokoll({ konto: k.id, lauf: l.id, benutzer: user.id, ereignis: "SEPA-Datei erstellt", details: `${f.filename} – in Hibiscus importieren und senden` });
    return { notify: "SEPA-Datei erstellt – bitte in Hibiscus importieren", reload_page: true };
  }

  const auftrag = { name: l.laufnummer.slice(0, 35), konto: String(k.hibiscus_id), termin: deDate(termin), pmtinfid: l.laufnummer,
    buchungen: pos.map((p) => ({ betrag: fmtDe(toCents(p.betrag)).replace(/\./g, ""), blz: p.bic || "", kontonummer: p.iban, name: p.empfaenger_name.slice(0, 70), verwendungszweck: p.verwendungszweck.slice(0, 140), endtoendid: p.end_to_end_id })) };
  await protokoll({ konto: k.id, lauf: l.id, benutzer: user.id, ereignis: "Übergabe an Hibiscus gestartet", details: `${pos.length} Buchungen, ${fmtDe(summe(pos))} EUR` });
  let ergebnis, msg, ref = null;
  try {
    const res = await rpc.call(rpcCfg(), "hibiscus.xmlrpc.sepasammelueberweisung.create", [auftrag]);
    if (CFG.null_support) { if (res == null || res === "") ergebnis = "erfolg"; else { ergebnis = "fehler"; msg = String(res).slice(0, 500); } }
    else if (res != null && String(res).trim() !== "") { ergebnis = "erfolg"; ref = String(res).slice(0, 100); }
    else { ergebnis = "unklar"; msg = "Leere Antwort von Hibiscus (vermutlich xmlrpc.supports.null=true in Hibiscus – Einstellung angleichen)"; }
  } catch (e) {
    if (e.fault) { ergebnis = "fehler"; msg = `Hibiscus lehnte ab: ${e.message}`; }
    else if (e.sent === false) { ergebnis = "fehler"; msg = `Hibiscus nicht erreicht: ${e.message}`; }
    else { ergebnis = "unklar"; msg = e.message; }
  }
  if (ergebnis === "erfolg") {
    await tl.updateRow({ status: "Übertragen", termin, hibiscus_ref: ref, uebertragen_am: new Date(), fehler: null }, l.id);
    for (const p of pos) { await ta.updateRow({ status: "übertragen" }, p.id); await rueckmelden(p, "übertragen"); }
    await protokoll({ konto: k.id, lauf: l.id, benutzer: user.id, ereignis: "In Hibiscus angelegt", details: `Referenz ${ref || "–"}; Sammelauftrag in Hibiscus prüfen und senden` });
    return { notify: `Sammelüberweisung in Hibiscus angelegt (${ref || "ohne Referenz"}) – dort prüfen und senden`, reload_page: true };
  }
  if (ergebnis === "fehler") {
    await tl.updateRow({ status: "Freigegeben", fehler: msg }, l.id);
    await protokoll({ konto: k.id, lauf: l.id, benutzer: user.id, ereignis: "Übergabe fehlgeschlagen (kein Auftrag angelegt)", details: msg });
    return fehler(msg);
  }
  await tl.updateRow({ status: "Unklar", fehler: msg }, l.id);
  for (const p of pos) await ta.updateRow({ status: "unklar" }, p.id);
  await protokoll({ konto: k.id, lauf: l.id, benutzer: user.id, ereignis: "Übergabe unklar – kein automatischer Neuversuch", details: msg });
  return fehler("Ausgang der Übergabe unklar: " + msg + " – in Hibiscus prüfen und Klärung dokumentieren");
}

async function laufKlaeren({ row, user, configuration: c = {} }) {
  const tl = T("hibiscus_lauf"), ta = T("hibiscus_auftrag");
  const l = await tl.getRow({ id: row.id });
  if (!l || l.status !== "Unklar") return fehler("Lauf ist nicht im Status Unklar");
  if (!(await hatRecht(user, idOf(l.konto), "Lauf erstellen", "Lauf freigeben"))) return fehler("Kein Recht für dieses Konto");
  if (!l.klaerung || l.klaerung.trim().length < 10) return fehler("Zuerst „Klärung dokumentieren“: Abgleich in Hibiscus beschreiben (mind. 10 Zeichen)");
  const pos = await positionen(l.id);
  if (c.ergebnis === "vorhanden") {
    await tl.updateRow({ status: "Übertragen", uebertragen_am: new Date() }, l.id);
    for (const p of pos) { await ta.updateRow({ status: "übertragen" }, p.id); await rueckmelden(p, "übertragen"); }
  } else if (c.ergebnis === "nicht vorhanden") {
    await tl.updateRow({ status: "Freigegeben" }, l.id);
    for (const p of pos) await ta.updateRow({ status: "im Lauf" }, p.id);
  } else return fehler("Ergebnis der Klärung nicht konfiguriert");
  await protokoll({ konto: idOf(l.konto), lauf: l.id, benutzer: user.id, ereignis: `Klärung: Auftrag ${c.ergebnis === "vorhanden" ? "in Hibiscus vorhanden" : "nicht in Hibiscus – erneute Übertragung möglich"}`, details: l.klaerung });
  return { notify: "Klärung gespeichert", reload_page: true };
}

async function laufAbbrechen({ row, user }) {
  const tl = T("hibiscus_lauf"), ta = T("hibiscus_auftrag");
  const l = await tl.getRow({ id: row.id });
  if (!l || !["Entwurf", "Freigegeben"].includes(l.status)) return fehler("Nur Läufe im Entwurf oder freigegebene, noch nicht übertragene Läufe können abgebrochen werden");
  if (!(await hatRecht(user, idOf(l.konto), "Lauf erstellen", "Lauf freigeben"))) return fehler("Kein Recht für dieses Konto");
  if (!(await statusWechsel(l.id, ["Entwurf", "Freigegeben"], "Abgebrochen"))) return fehler("Status wurde zwischenzeitlich geändert");
  for (const p of await positionen(l.id)) { await ta.updateRow({ status: "vorgemerkt", lauf: null, end_to_end_id: null }, p.id); await rueckmelden(p, "vorgemerkt"); }
  await protokoll({ konto: idOf(l.konto), lauf: l.id, benutzer: user.id, ereignis: `Lauf ${l.laufnummer} abgebrochen`, details: "Aufträge wieder vorgemerkt" });
  return { notify: "Lauf abgebrochen, Aufträge wieder vorgemerkt", reload_page: true };
}

async function auftragStornieren({ row, user }) {
  const ta = T("hibiscus_auftrag");
  const a = await ta.getRow({ id: row.id });
  if (!a || a.status !== "vorgemerkt") return fehler("Nur vorgemerkte Aufträge (ohne Lauf) können storniert werden");
  if (!(await hatRecht(user, idOf(a.konto), "Lauf erstellen", "Lauf freigeben"))) return fehler("Kein Recht für dieses Konto");
  await ta.updateRow({ status: "storniert" }, a.id);
  await rueckmelden(a, "storniert");
  await protokoll({ konto: idOf(a.konto), auftrag: a.id, benutzer: user.id, ereignis: `Auftrag ${a.referenz} storniert` });
  return { notify: "Auftrag storniert", reload_page: true };
}

// Kontoumsaetze lesen: End-to-End-ID im Verwendungszweck und Betrag muessen passen
async function umsatzAbgleich() {
  if (!CFG.url) return { notify: "Hibiscus-Verbindung nicht konfiguriert – Abgleich übersprungen" };
  const tl = T("hibiscus_lauf"), ta = T("hibiscus_auftrag");
  const grenze = Date.now() - (Number(CFG.umsatz_tage) || 60) * 864e5;
  const laeufe = (await tl.getRows({ status: "Übertragen" })).filter((l) => !l.termin || new Date(`${ymd(l.termin)}T12:00:00`).getTime() > grenze);
  let n = 0;
  const fehlerListe = [];
  for (const l of laeufe) {
    try {
      const k = await T("hibiscus_konto").getRow({ id: idOf(l.konto) });
      if (!k || !k.hibiscus_id) continue;
      const offen = (await positionen(l.id)).filter((p) => p.status === "übertragen");
      if (offen.length) {
        const von = new Date(new Date(`${ymd(l.termin || l.uebertragen_am)}T12:00:00`).getTime() - 5 * 864e5);
        const ums = (await rpc.call(rpcCfg(), "hibiscus.xmlrpc.umsatz.list", [{ konto_id: String(k.hibiscus_id), "datum:min": deDate(von) }])) || [];
        for (const p of offen) {
          const hit = ums.find((u) => String(u.zweck_raw || u.zweck || "").replace(/\s/g, "").includes(p.end_to_end_id) && toCents(u.betrag) === -toCents(p.betrag));
          if (!hit) continue;
          const datum = fromDe(hit.datum || hit.valuta) || ymd(new Date());
          await ta.updateRow({ status: "ausgeführt", ausgefuehrt_am: datum }, p.id);
          await rueckmelden(p, "ausgeführt", datum);
          await protokoll({ konto: k.id, lauf: l.id, auftrag: p.id, ereignis: `Ausführung erkannt: ${p.referenz}`, details: `Kontoumsatz ${hit.id || ""} vom ${deDate(datum)}` });
          n++;
        }
      }
      const rest = (await positionen(l.id)).filter((p) => p.status !== "ausgeführt");
      if (!rest.length) { await tl.updateRow({ status: "Abgeschlossen" }, l.id); await protokoll({ konto: k.id, lauf: l.id, ereignis: `Lauf ${l.laufnummer} abgeschlossen` }); }
    } catch (e) { fehlerListe.push(`${l.laufnummer}: ${e.message}`); }
  }
  return fehlerListe.length ? fehler(`Umsatzabgleich: ${n} erkannt, Fehler: ${fehlerListe.join("; ")}`) : { notify: `Umsatzabgleich: ${n} Ausführungen erkannt` };
}

async function kontenAbgleichen() {
  const liste = (await rpc.call(rpcCfg(), "hibiscus.xmlrpc.konto.find", [])) || [];
  const tk = T("hibiscus_konto");
  let n = 0;
  const ohne = [];
  for (const k of await tk.getRows({})) {
    const hit = liste.find((h) => normIban(h.iban || "") === normIban(k.iban || ""));
    if (hit) { if (String(hit.id) !== String(k.hibiscus_id || "")) { await tk.updateRow({ hibiscus_id: String(hit.id), bic: k.bic || hit.bic || null }, k.id); n++; } }
    else ohne.push(k.bezeichnung);
  }
  return { notify: `${liste.length} Konten in Hibiscus, ${n} Zuordnungen gesetzt${ohne.length ? `; ohne Treffer: ${ohne.join(", ")}` : ""}` };
}

// ---------- Aktionen ----------
const vormerkenFelder = [
  { name: "bedingung", label: "Bedingung", type: "String", sublabel: "Formel, z. B. status === \"Freigegeben\" && zahlstatus === \"offen\"" },
  { name: "konto", label: "Konto-Schlüssel (Formel)", type: "String", required: true, sublabel: "liefert hibiscus_konto.schluessel, z. B. empfaenger.kuerzel" },
  { name: "name", label: "Empfängername (Formel)", type: "String", required: true },
  { name: "iban", label: "IBAN (Formel)", type: "String", required: true },
  { name: "bic", label: "BIC (Formel)", type: "String" },
  { name: "betrag", label: "Betrag (Formel)", type: "String", required: true },
  { name: "zweck", label: "Verwendungszweck (Formel)", type: "String", required: true },
  { name: "termin", label: "Wunschtermin (Formel)", type: "String" },
  { name: "referenz", label: "Referenz (Formel)", type: "String" },
  { name: "status_feld", label: "Rückmeldung: Statusfeld der Quelle", type: "String" },
  { name: "datum_feld", label: "Rückmeldung: Datumsfeld für Ausführung", type: "String" },
];
// Schreibschutz: Konten, Läufe, Aufträge und Protokoll schreibt nur das Plugin selbst (Aktionen ohne Benutzerkontext).
// Die Eigentümerformel der Tabellen gibt Kontoberechtigten Lesezugriff – Saltcorn würde damit aber auch Ändern/Löschen
// über Ansichten und REST-API erlauben (z. B. IBAN/Betrag eines Auftrags, eigene Freigabe). Ausnahme: Klärungsnachweis.
const leerGleich = (a, b) => (a == null || a === "" ? "" : String(a && typeof a === "object" && "id" in a ? a.id : a)) === (b == null || b === "" ? "" : String(b && typeof b === "object" && "id" in b ? b.id : b));
async function schreibschutz({ table, row, old_row, updated_fields, user, configuration: c = {} }) {
  if (!user || user.role_id === 1) return; // Plugin-Aktionen, Hintergrundaufträge, Administratoren
  const tab = (table && table.name) || "Tabelle";
  if (!c.loeschen && old_row && tab === "hibiscus_lauf") {
    const neu = updated_fields || row || {};
    const felder = Object.keys(neu).filter((k) => k !== "id" && !leerGleich(neu[k], old_row[k]));
    if (felder.length && felder.every((k) => k === "klaerung")) {
      if (old_row.status !== "Unklar") return { error: "Klärungsnachweis nur bei Status „Unklar“" };
      if (await hatRecht(user, idOf(old_row.konto), "Lauf erstellen", "Lauf freigeben")) return;
      return { error: "Kein Recht für dieses Konto" };
    }
    if (!felder.length) return;
  }
  const text = `${tab}: ${c.loeschen ? "Löschen" : old_row ? "Ändern" : "Anlegen"} nur über die Zahlungsverkehr-Aktionen bzw. durch Administratoren`;
  if (c.loeschen) throw new Error(text); // Delete-Trigger laufen vor dem Löschen; der Fehler bricht ab
  return { error: text };
}

const actions = {
  hibiscus_schreibschutz: { description: "Validate-/Delete-Trigger: Schreiben nur durch Plugin-Aktionen oder Administratoren (Klärungsnachweis für Kontoberechtigte)",
    configFields: [{ name: "loeschen", label: "Delete-Trigger", type: "Bool" }], run: schreibschutz },
  hibiscus_auftrag_vormerken: {
    description: "Überweisung aus einer beliebigen Tabelle als Hibiscus-Auftrag vormerken (Trigger Insert/Update oder Schaltfläche). Formeln sehen Schlüsselfelder als Objekte.",
    configFields: vormerkenFelder, run: vormerken,
  },
  hibiscus_lauf_bilden: { description: "Vorgemerkte Aufträge eines Kontos zu einem Zahlungslauf zusammenfassen (Recht „Lauf erstellen“)", requireRow: true,
    configFields: [{ name: "tage_voraus", label: "Aufträge mit Wunschtermin bis heute + Tage", type: "Integer", default: 3 }], run: laufBilden },
  hibiscus_lauf_freigeben: { description: "Zahlungslauf freigeben (Recht „Lauf freigeben“, Vier-Augen-Prinzip)", requireRow: true, configFields: [], run: laufFreigeben },
  hibiscus_lauf_uebertragen: { description: "Freigegebenen Lauf per XML-RPC in Hibiscus anlegen bzw. SEPA-Datei erstellen", requireRow: true, configFields: [], run: laufUebertragen },
  hibiscus_lauf_klaeren: { description: "Unklare Übergabe nach Prüfung in Hibiscus abschließen", requireRow: true,
    configFields: [{ name: "ergebnis", label: "Ergebnis", type: "String", required: true, attributes: { options: "vorhanden,nicht vorhanden" } }], run: laufKlaeren },
  hibiscus_lauf_abbrechen: { description: "Nicht übertragenen Lauf abbrechen, Aufträge wieder vormerken", requireRow: true, configFields: [], run: laufAbbrechen },
  hibiscus_auftrag_stornieren: { description: "Vorgemerkten Auftrag stornieren und an die Quelle melden", requireRow: true, configFields: [], run: auftragStornieren },
  hibiscus_umsatz_abgleich: { description: "Kontoumsätze aus Hibiscus lesen, Ausführung erkennen und an die Quelle melden", configFields: [], run: umsatzAbgleich },
  hibiscus_konten_abgleichen: { description: "Hibiscus-Konto-IDs anhand der IBAN übernehmen", configFields: [], run: async () => { try { return await kontenAbgleichen(); } catch (e) { return fehler(e.message); } } },
  hibiscus_verbindung_testen: { description: "XML-RPC-Verbindung zu Hibiscus testen", configFields: [],
    run: async () => { try { const l = (await rpc.call(rpcCfg(), "hibiscus.xmlrpc.konto.find", [])) || []; return { notify: `Verbindung in Ordnung – ${l.length} Konten in Hibiscus` }; } catch (e) { return fehler("Hibiscus-Test fehlgeschlagen: " + e.message); } } },
  hibiscus_einrichten: { description: "Hibiscus-Struktur prüfen und fehlende Tabellen, Ansichten, Seiten, Trigger und Menüeinträge ergänzen", configFields: [],
    run: async () => { const log = await aufbau.ensure(spec); await getState().setConfig("hibiscus_eingerichtet", VERSION); return { notify: log.length ? log.join("; ") : "Struktur vollständig" }; } },
};

// ---------- geschuetzter Download der SEPA-Datei ----------
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const routes = [{
  url: "/hibiscus/sepa", method: "get",
  callback: async (req, res) => {
    const ref = String(req.query.f || "");
    const u = req.user;
    const ok = u && u.id && ref && (u.role_id === 1 || (await T("hibiscus_lauf").getRows({ sepa_datei: ref }, { forUser: u, limit: 1 })).length > 0);
    const f = ok ? await File.findOne(ref) : null;
    if (!f) return res.status(404).send("Nicht gefunden");
    res.setHeader("Content-Type", "application/xml");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(f.filename)}`);
    res.send(await f.get_contents());
  },
}];
const fileviews = {
  hibiscus_download: { isEdit: false, description: "Geschützter Download der SEPA-Datei (nur mit Kontoberechtigung)",
    run: (p, n) => (p ? `<a class="btn btn-sm btn-outline-secondary" href="/hibiscus/sepa?f=${esc(encodeURIComponent(p))}">${esc(String(n || p).split("/").pop())}</a>` : "") },
};

module.exports = {
  sc_plugin_api_version: 1,
  plugin_name: "saltcorn-hibiscus",
  configuration_workflow,
  actions: (cfg) => { if (cfg) CFG = cfg; return actions; }, routes: (cfg) => { if (cfg) CFG = cfg; return routes; }, fileviews: (cfg) => { if (cfg) CFG = cfg; return fileviews; }, fieldviews: () => ({ ...require("./lib/zahl").fieldviews, ...require("./lib/aufbau").SCHALTER }),
  api: { vormerken, umsatzAbgleich },
  onLoad: async (cfg) => {
    CFG = cfg || {};
    try {
      const st = getState();
      if (!st) return;
      const rep = []; await aufbau.angleichen(spec, rep); await aufbau.repairViews(spec.views || [], rep); if (rep.length) st.log(2, "saltcorn-hibiscus: " + rep.join("; "));
      if (st.getConfig("hibiscus_eingerichtet", null)) return;
      const log = await aufbau.ensure(spec);
      await st.setConfig("hibiscus_eingerichtet", VERSION);
      if (log.length) st.log(2, "saltcorn-hibiscus Ersteinrichtung: " + log.join("; "));
      // Quellmodule (z. B. saltcorn-invoicedesk) ergaenzen ihren Trigger auf hibiscus_auftrag_vormerken erst, wenn diese Aktion existiert
      const ivd = st.actions && st.actions.invoicedesk_einrichten;
      if (ivd) { const r = await ivd.run({ configuration: {} }); if (r && r.notify) st.log(2, "saltcorn-invoicedesk Ergänzung: " + r.notify); }
    } catch (e) { try { getState().log(1, "saltcorn-hibiscus Ersteinrichtung: " + e.message); } catch (_) {} }
  },
};
