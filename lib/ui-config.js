"use strict";
const { q, one, tx } = require("./common/db");
const H = require("./common/html");
const { encrypt } = require("./common/crypto");
const { normIban, fmtIban, maskIban } = require("./common/iban");
const api = require("./api");
const R = require("./runs");
const { esc } = H;

module.exports = function (routes, { get, post, page, deny, flashBack, P }) {
  // ---------- Ziele & Kontoprofile ----------
  get("/profile", async (req, res, ctx) => {
    const pf = ctx.firms("zahlungsprofil_admin", "zahlungslauf", "revision");
    if (!ctx.admin && !pf.length) return deny(res);
    const ziele = await q("SELECT * FROM hib_ziel ORDER BY ziel_key");
    const z = ziele.find((x) => String(x.id) === req.query.ziel) || { umgebung: "Test", tls_pruefen: true, timeout_s: 30, aktiv: true };
    let h = "";
    h += H.card("Hibiscus-Zielprofile", H.table([{ label: "Schlüssel", key: "ziel_key" }, { label: "Bezeichnung", key: "bezeichnung" }, { label: "Umgebung", key: "umgebung" }, { label: "XML-RPC", key: (x) => x.rpc_url || "– (nur Datei)" },
      { label: "supports.null", key: (x) => (x.null_support ? "true" : "false") }, { label: "RPC-Abnahme", key: (x) => H.fmtTs(x.rpc_abnahme_am) }, { label: "aktiv", key: (x) => (x.aktiv ? "ja" : "nein") },
      { label: "", raw: (x) => (ctx.admin ? `<a class="btn btn-sm btn-outline-primary" href="${P}/profile?ziel=${x.id}">bearbeiten</a> ` + (x.rpc_url ? H.btnPost(req, `${P}/ziel/${x.id}/test`, "Verbindung/Konten testen") : "") : "") }], ziele) +
      (ctx.admin ? `<h6>${z.id ? "Zielprofil bearbeiten" : "Neues Zielprofil"}</h6>` + H.form(req, `${P}/ziel`, `<input type="hidden" name="id" value="${esc(z.id || "")}">
        <div class="row"><div class="col-md-3">${H.input("ziel_key", "Schlüssel", z.ziel_key, { required: true })}</div><div class="col-md-5">${H.input("bezeichnung", "Bezeichnung", z.bezeichnung, { required: true })}</div><div class="col-md-2">${H.input("umgebung", "Umgebung", z.umgebung, { type: "select", options: ["Test", "Produktion"] })}</div><div class="col-md-2">${H.input("timeout_s", "Timeout (s)", z.timeout_s)}</div></div>
        <div class="row"><div class="col-md-5">${H.input("rpc_url", "XML-RPC-URL (leer = nur Dateimodus)", z.rpc_url, { placeholder: "https://hibiscus.intern:8080/xmlrpc/" })}</div><div class="col-md-2">${H.input("rpc_user", "Benutzer", z.rpc_user || "admin")}</div><div class="col-md-3">${H.input("password", "Master-Passwort (leer = unverändert)", "", { type: "password" })}</div>
        <div class="col-md-2">${H.input("tls_pruefen", "Zertifikat prüfen", z.tls_pruefen, { type: "checkbox" })}${H.input("null_support", "xmlrpc.supports.null", z.null_support, { type: "checkbox" })}${H.input("aktiv", "aktiv", z.aktiv, { type: "checkbox" })}</div></div>
        ${H.input("ca_ref", "CA-Zertifikat (PEM, optional, für selbstsignierte Jameica-Zertifikate)", z.ca_ref, { type: "textarea" })}`) +
        (z.id && z.rpc_url ? `<details class="mt-2"><summary>RPC-Abnahme dokumentieren</summary>${H.form(req, `${P}/ziel/${z.id}/abnahme`, H.input("nachweis", "Nachweis: Testauftrag angelegt, blieb ungesendet, keine automatische Synchronisation sendet Aufträge", "", { type: "textarea" }), "Abnahme dokumentieren", "btn-outline-warning")}</details>` : "") : ""));
    const profs = await q(`SELECT p.*, f.firma_key, b.konto_key, b.iban_norm, b.kontoinhaber, z.ziel_key, u1.email AS ersteller, u2.email AS bestaetiger FROM hib_kontoprofil p JOIN org_firma f ON f.id=p.firma_id JOIN org_bankverbindung b ON b.id=p.bankverbindung_id JOIN hib_ziel z ON z.id=p.ziel_id
       LEFT JOIN users u1 ON u1.id=p.erstellt_von LEFT JOIN users u2 ON u2.id=p.bestaetigt_von WHERE p.firma_id = ANY($1::int[]) OR $2 ORDER BY f.firma_key, p.revision DESC`, [pf, ctx.admin]);
    const af = ctx.firms("zahlungsprofil_admin");
    h += H.card("Kontoprofile (feste Kontovorgabe je Firma)", `<p class="small text-muted">Je Firma genau ein gültiges, von einer zweiten Person bestätigtes Standardkonto (EUR). Änderungen erzeugen eine neue Revision; sie wird erst mit der Bestätigung wirksam. Bereits gebildete Läufe werden nicht umgestellt.</p>` +
      H.table([{ label: "Firma", key: "firma_key" }, { label: "Rev.", key: "revision" }, { label: "Konto", key: (p) => `${p.konto_key} · ${p.kontoinhaber} · ${fmtIban(p.iban_norm)}` }, { label: "Ziel", key: "ziel_key" }, { label: "Modus", key: (p) => p.modus + (p.modus === "RPC" ? ` (Konto-ID ${p.hib_konto_id})` : ` (${p.pain_profil})`) },
        { label: "Lauf 4-Augen", key: (p) => (p.lauf_vier_augen ? "ja" : "nein") }, { label: "Status", raw: (p) => (p.gueltig_bis ? H.badge("abgelöst", "dark") : p.bestaetigt_von ? H.badge("gültig", "success") : H.badge("wartet auf Bestätigung", "warning")) },
        { label: "erstellt / bestätigt", key: (p) => `${p.ersteller || ""} / ${p.bestaetiger || ""} ${H.fmtTs(p.bestaetigt_am)}` },
        { label: "", raw: (p) => (!p.bestaetigt_von && !p.gueltig_bis && ctx.has(p.firma_id, "zahlungsprofil_admin") && p.erstellt_von !== ctx.uid ? H.btnPost(req, `${P}/kontoprofil/${p.id}/bestaetigen`, "bestätigen", "btn-outline-success btn-sm") : "") }], profs));
    if (af.length) {
      const banks = await q("SELECT b.*, f.firma_key FROM org_bankverbindung b JOIN org_firma f ON f.id=b.inhaber_firma_id WHERE b.inhaber_firma_id = ANY($1::int[]) AND b.aktiv AND b.pruefstatus='bestätigt' ORDER BY f.firma_key", [af]);
      h += H.card("Neue Kontoprofil-Revision", banks.length ? H.form(req, `${P}/kontoprofil`, `<div class="row"><div class="col-md-5">${H.input("bankverbindung_id", "Eigenes bestätigtes Konto (bestimmt die Firma)", "", { type: "select", options: banks.map((b) => [b.id, `${b.firma_key}: ${b.konto_key} – ${fmtIban(b.iban_norm)}`]) })}</div>
        <div class="col-md-3">${H.input("ziel_id", "Hibiscus-Ziel", "", { type: "select", options: ziele.filter((x) => x.aktiv).map((x) => [x.id, x.ziel_key]) })}</div><div class="col-md-2">${H.input("modus", "Modus", "Datei", { type: "select", options: [["Datei", "Datei (Standard)"], ["RPC", "Automatisch anlegen (RPC)"]] })}</div>
        <div class="col-md-2">${H.input("pain_profil", "SEPA-Profil", "pain.001.001.03", { type: "select", options: ["pain.001.001.03", "pain.001.001.09"] })}</div></div>
        <div class="row"><div class="col-md-4">${H.input("hib_konto_id", "Hibiscus-Konto-ID (Pflicht bei RPC; siehe Verbindungstest)", "")}</div><div class="col-md-4">${H.input("lauf_vier_augen", "Laufbestätigung durch zweite Person", false, { type: "checkbox" })}</div></div>`, "Revision anlegen") : H.alert("Keine bestätigte eigene Bankverbindung vorhanden (Stammdaten → Bankverbindungen).", "warning"));
    }
    if (ctx.admin) {
      const Trigger = require("@saltcorn/data/models/trigger");
      const t = await Trigger.findOne({ name: "Hibiscus Wartung" });
      h += H.card("Hintergrundjob", `<p class="small">Wartung (hängende Übergaben → unklar, Umsatzabgleich für übergebene Läufe): ${t ? H.badge("Trigger vorhanden (" + esc(t.when_trigger) + ")", "success") : H.badge("kein Trigger", "warning")}</p>` +
        H.btnPost(req, `${P}/trigger`, "Trigger anlegen/prüfen („Often“)") + " " + H.btnPost(req, `${P}/wartung`, "Wartung jetzt ausführen", "btn-outline-secondary btn-sm"));
    }
    page(req, res, "/profile", "Ziele & Kontoprofile", h);
  });
  post("/trigger", async (req, res, ctx) => {
    if (!ctx.admin) return deny(res);
    const Trigger = require("@saltcorn/data/models/trigger");
    if (!(await Trigger.findOne({ name: "Hibiscus Wartung" }))) await Trigger.create({ name: "Hibiscus Wartung", action: "hibiscus_wartung", when_trigger: "Often", configuration: {}, min_role: 1 });
    flashBack(req, res, `${P}/profile`, null, "Trigger „Hibiscus Wartung“ ist eingerichtet.");
  });
  post("/wartung", async (req, res, ctx) => {
    if (!ctx.admin) return deny(res);
    const r = await R.wartung();
    flashBack(req, res, `${P}/profile`, null, "Wartung: " + JSON.stringify(r));
  });
  post("/ziel", async (req, res, ctx) => {
    if (!ctx.admin) return deny(res);
    const b = req.body;
    if (b.rpc_url && !/^https:\/\//.test(b.rpc_url) && b.umgebung === "Produktion") return flashBack(req, res, `${P}/profile`, "Produktivziele nur per HTTPS.");
    const v = [b.ziel_key.trim(), b.bezeichnung, b.umgebung, b.rpc_url || null, b.rpc_user || "admin", b.ca_ref || null, !!b.tls_pruefen, !!b.null_support, Math.max(5, Math.min(300, Number(b.timeout_s) || 30)), !!b.aktiv];
    if (b.id) {
      await q("UPDATE hib_ziel SET ziel_key=$2,bezeichnung=$3,umgebung=$4,rpc_url=$5,rpc_user=$6,ca_ref=$7,tls_pruefen=$8,null_support=$9,timeout_s=$10,aktiv=$11 WHERE id=$1", [b.id, ...v]);
      if (b.password) await q("UPDATE hib_ziel SET secret_ref=$2 WHERE id=$1", [b.id, encrypt(b.password)]);
      // Aenderung der Verbindung hebt Abnahme auf
      await q("UPDATE hib_ziel SET rpc_abnahme_am=NULL, rpc_abnahme_von=NULL WHERE id=$1 AND ($2::boolean)", [b.id, !!b.password]);
    } else await q("INSERT INTO hib_ziel(ziel_key,bezeichnung,umgebung,rpc_url,rpc_user,ca_ref,tls_pruefen,null_support,timeout_s,aktiv,secret_ref) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", [...v, b.password ? encrypt(b.password) : null]);
    flashBack(req, res, `${P}/profile`, null, "Zielprofil gespeichert.");
  });
  post("/ziel/:id/test", async (req, res, ctx) => {
    if (!ctx.admin) return deny(res);
    const z = await one("SELECT * FROM hib_ziel WHERE id=$1", [req.params.id]);
    try { const k = await R.kontenImZiel(z); flashBack(req, res, `${P}/profile`, null, `Verbindung ok. Konten: ` + k.map((x) => `ID ${x.id}: ${x.bezeichnung || x.name || ""} ${maskIban(x.iban || "")}`).join("; ")); }
    catch (e) { flashBack(req, res, `${P}/profile`, "Verbindung fehlgeschlagen: " + e.message); }
  });
  post("/ziel/:id/abnahme", async (req, res, ctx) => {
    if (!ctx.admin) return deny(res);
    if (!req.body.nachweis || req.body.nachweis.length < 20) return flashBack(req, res, `${P}/profile`, "Nachweis zu kurz.");
    await tx(async (c) => {
      await q("UPDATE hib_ziel SET rpc_abnahme_am=now(), rpc_abnahme_von=$2 WHERE id=$1", [req.params.id, ctx.uid], c);
      await q("INSERT INTO hib_uebergabe(ereignis,akteur_id,ergebnis,klaerungsnachweis,korrelation) VALUES('RPC-Abnahme Zielprofil',$1,'info',$2,$3)", [ctx.uid, req.body.nachweis, "ziel:" + req.params.id], c);
    });
    flashBack(req, res, `${P}/profile`, null, "Abnahme dokumentiert.");
  });
  post("/kontoprofil", async (req, res, ctx) => {
    const b = req.body;
    const bank = await one("SELECT * FROM org_bankverbindung WHERE id=$1", [b.bankverbindung_id]);
    if (!bank || !ctx.has(bank.inhaber_firma_id, "zahlungsprofil_admin")) return deny(res);
    if (bank.pruefstatus !== "bestätigt" || !bank.aktiv) return flashBack(req, res, `${P}/profile`, "Konto nicht bestätigt.");
    if (b.modus === "RPC" && !b.hib_konto_id) return flashBack(req, res, `${P}/profile`, "Für RPC ist die Hibiscus-Konto-ID Pflicht.");
    await tx(async (c) => {
      await q("SELECT pg_advisory_xact_lock(4711005, $1)", [bank.inhaber_firma_id], c);
      const open = await one("SELECT id FROM hib_kontoprofil WHERE firma_id=$1 AND bestaetigt_von IS NULL AND gueltig_bis IS NULL", [bank.inhaber_firma_id], c);
      if (open) throw new R.Fehler("Es wartet bereits eine Revision auf Bestätigung.");
      const r = await one("SELECT coalesce(max(revision),0)+1 n FROM hib_kontoprofil WHERE firma_id=$1", [bank.inhaber_firma_id], c);
      await q("INSERT INTO hib_kontoprofil(firma_id,bankverbindung_id,ziel_id,hib_konto_id,revision,standard,modus,pain_profil,lauf_vier_augen,erstellt_von) VALUES($1,$2,$3,$4,$5,false,$6,$7,$8,$9)",
        [bank.inhaber_firma_id, bank.id, b.ziel_id, b.hib_konto_id || null, r.n, b.modus, b.pain_profil, !!b.lauf_vier_augen, ctx.uid], c);
    });
    flashBack(req, res, `${P}/profile`, null, "Revision angelegt; Bestätigung durch eine zweite Person mit Recht Zahlungsprofil-Admin erforderlich.");
  });
  post("/kontoprofil/:id/bestaetigen", async (req, res, ctx) => {
    const p = await one(`SELECT p.*, b.iban_norm, b.inhaber_firma_id, b.pruefstatus, b.aktiv AS bank_aktiv FROM hib_kontoprofil p JOIN org_bankverbindung b ON b.id=p.bankverbindung_id WHERE p.id=$1`, [req.params.id]);
    if (!p || !ctx.has(p.firma_id, "zahlungsprofil_admin")) return deny(res);
    if (p.erstellt_von === ctx.uid) return flashBack(req, res, `${P}/profile`, "Vier-Augen-Prinzip: Bestätigung durch eine andere Person.");
    if (p.inhaber_firma_id !== p.firma_id || p.pruefstatus !== "bestätigt" || !p.bank_aktiv) return flashBack(req, res, `${P}/profile`, "Konto passt nicht zur Firma oder ist nicht bestätigt.");
    if (p.modus === "RPC") {
      const z = await one("SELECT * FROM hib_ziel WHERE id=$1", [p.ziel_id]);
      let k; try { k = await R.kontenImZiel(z); } catch (e) { return flashBack(req, res, `${P}/profile`, "RPC-Konto kann nicht geprüft werden: " + e.message); }
      const m = k.filter((x) => String(x.id) === String(p.hib_konto_id));
      if (m.length !== 1 || normIban(m[0].iban || "") !== p.iban_norm) return flashBack(req, res, `${P}/profile`, `Hibiscus-Konto ${p.hib_konto_id} nicht gefunden oder IBAN stimmt nicht mit der bestätigten Bankverbindung überein.`);
    }
    await tx(async (c) => {
      await q("SELECT pg_advisory_xact_lock(4711005, $1)", [p.firma_id], c);
      await q("UPDATE hib_kontoprofil SET gueltig_bis=now(), standard=false WHERE firma_id=$1 AND waehrung=$2 AND standard AND gueltig_bis IS NULL", [p.firma_id, p.waehrung], c);
      await q("UPDATE hib_kontoprofil SET standard=true, gueltig_ab=now(), bestaetigt_von=$2, bestaetigt_am=now() WHERE id=$1", [p.id, ctx.uid], c);
      await q("INSERT INTO hib_uebergabe(ereignis,akteur_id,ergebnis,korrelation) VALUES($1,$2,'info',$3)", [`Kontoprofil Rev. ${p.revision} bestätigt`, ctx.uid, `firma:${p.firma_id}`], c);
    });
    flashBack(req, res, `${P}/profile`, null, "Kontoprofil gültig.");
  });

  // ---------- Quellen ----------
  get("/quellen", async (req, res, ctx) => {
    const af = ctx.firms("zahlungsprofil_admin");
    if (!ctx.admin && !af.length) return deny(res);
    const qs = await q("SELECT * FROM hib_quelle ORDER BY source_key");
    const qr = await q("SELECT r.*, qu.source_key, f.firma_key FROM hib_quellrecht r JOIN hib_quelle qu ON qu.id=r.quelle_id JOIN org_firma f ON f.id=r.firma_id ORDER BY qu.source_key, f.firma_key");
    let h = "";
    if (req.session && req.session.hibNewToken) { h += H.alert(`Neues Token für Quelle ${req.session.hibNewToken.key} (wird nur einmal angezeigt): ${req.session.hibNewToken.token}`, "warning"); delete req.session.hibNewToken; }
    h += H.card("Zugelassene Quellen", H.table([{ label: "Schlüssel", key: "source_key" }, { label: "Bezeichnung", key: "bezeichnung" }, { label: "Token", key: (s) => (s.auth_binding ? "gesetzt" : "fehlt") }, { label: "aktiv", key: (s) => (s.aktiv ? "ja" : "nein") },
      { label: "", raw: (s) => (ctx.admin ? H.btnPost(req, `${P}/quelle/${s.id}/token`, "neues Token", "btn-outline-warning btn-sm", {}, "Neues Token erzeugen? Das alte wird sofort ungültig.") + " " + H.btnPost(req, `${P}/quelle/${s.id}/aktiv`, s.aktiv ? "deaktivieren" : "aktivieren", "btn-outline-secondary btn-sm") : "") }], qs) +
      (ctx.admin ? H.form(req, `${P}/quelle`, `<div class="row"><div class="col-md-4">${H.input("source_key", "Quellenschlüssel (z. B. invoicedesk, reisekosten)", "", { required: true })}</div><div class="col-md-8">${H.input("bezeichnung", "Bezeichnung", "", { required: true })}</div></div>`, "Quelle anlegen") : ""));
    const banks = await q("SELECT b.konto_key, b.iban_norm, f.id fid, f.firma_key FROM org_bankverbindung b JOIN org_firma f ON f.id=b.inhaber_firma_id WHERE b.aktiv AND b.pruefstatus='bestätigt' AND (f.id = ANY($1::int[]) OR $2) ORDER BY f.firma_key", [af, ctx.admin && !af.length ? false : false]);
    h += H.card("Quellenrechte (Quelle × Firma × Konto)", H.table([{ label: "Quelle", key: "source_key" }, { label: "Firma", key: "firma_key" }, { label: "Konto", key: "konto_key" }, { label: "aktiv", key: (r) => (r.aktiv ? "ja" : "nein") },
      { label: "", raw: (r) => (ctx.has(r.firma_id, "zahlungsprofil_admin") ? H.btnPost(req, `${P}/quellrecht/${r.id}/aktiv`, r.aktiv ? "entziehen" : "aktivieren", "btn-outline-secondary btn-sm") : "") }], qr) +
      (banks.length && qs.length ? H.form(req, `${P}/quellrecht`, `<div class="row"><div class="col-md-4">${H.input("quelle_id", "Quelle", "", { type: "select", options: qs.map((s) => [s.id, s.source_key]) })}</div><div class="col-md-8">${H.input("konto", "Firma / Konto", "", { type: "select", options: banks.map((b) => [`${b.fid}|${b.konto_key}`, `${b.firma_key}: ${b.konto_key} – ${maskIban(b.iban_norm)}`]) })}</div></div>`, "Recht erteilen") : "<p class=\"small text-muted\">Quellenrechte erteilen Personen mit Recht Zahlungsprofil-Admin der Firma.</p>"));
    h += H.card("Testanweisung über den Vertrag einreichen (PaymentInstruction v1)", `<p class="small text-muted">Für den Pakettest ohne saltcorn-invoicedesk, z. B. eine genehmigte Auslagenerstattung einer eigenen Testquelle. Es gelten dieselben Prüfungen wie für jede Quelle.</p>` +
      H.form(req, `${P}/quellen/test`, H.input("token", "Quellen-Token", "", { type: "password" }) + H.input("json", "Anweisung (JSON)", JSON.stringify({ schema_version: 1, source_id: "reisekosten", obligation_id: "RK-2026-0001", revision: 1, company_key: "FIRMA", creditor_name: "Erika Mustermann", creditor_iban: "DE02120300000000202051", amount: "123.45", currency: "EUR", remittance: "Reisekosten RK-2026-0001", requested_date: H.isoDate(new Date()), approval_ref: "RK-2026-0001/freigabe", approved_at: new Date().toISOString() }, null, 1), { type: "textarea", rows: 8 }), "Einreichen", "btn-outline-primary"));
    page(req, res, "/quellen", "Quellen", h);
  });
  post("/quelle", async (req, res, ctx) => {
    if (!ctx.admin) return deny(res);
    const k = String(req.body.source_key || "").trim();
    if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(k)) return flashBack(req, res, `${P}/quellen`, "Schlüssel: Kleinbuchstaben, Ziffern, _ und -.");
    const t = api.newToken();
    await q("INSERT INTO hib_quelle(source_key,bezeichnung,auth_binding) VALUES($1,$2,$3)", [k, req.body.bezeichnung, api.hashToken(t)]);
    if (req.session) req.session.hibNewToken = { key: k, token: t };
    flashBack(req, res, `${P}/quellen`, null, "Quelle angelegt.");
  });
  post("/quelle/:id/token", async (req, res, ctx) => {
    if (!ctx.admin) return deny(res);
    const t = api.newToken(); const s = await one("UPDATE hib_quelle SET auth_binding=$2 WHERE id=$1 RETURNING source_key", [req.params.id, api.hashToken(t)]);
    if (req.session) req.session.hibNewToken = { key: s.source_key, token: t };
    flashBack(req, res, `${P}/quellen`, null, "Token erneuert.");
  });
  post("/quelle/:id/aktiv", async (req, res, ctx) => { if (!ctx.admin) return deny(res); await q("UPDATE hib_quelle SET aktiv=NOT aktiv WHERE id=$1", [req.params.id]); flashBack(req, res, `${P}/quellen`); });
  post("/quellrecht", async (req, res, ctx) => {
    const [fid, kk] = String(req.body.konto || "").split("|"); const firma = Number(fid);
    if (!ctx.has(firma, "zahlungsprofil_admin")) return deny(res);
    const b = await one("SELECT 1 FROM org_bankverbindung WHERE inhaber_firma_id=$1 AND konto_key=$2 AND aktiv AND pruefstatus='bestätigt'", [firma, kk]);
    if (!b) return flashBack(req, res, `${P}/quellen`, "Konto gehört nicht zur Firma oder ist nicht bestätigt.");
    await q("INSERT INTO hib_quellrecht(quelle_id,firma_id,konto_key,erteilt_von) VALUES($1,$2,$3,$4) ON CONFLICT (quelle_id,firma_id,konto_key) DO UPDATE SET aktiv=true, erteilt_von=$4, erteilt_am=now()", [req.body.quelle_id, firma, kk, ctx.uid]);
    flashBack(req, res, `${P}/quellen`, null, "Quellenrecht erteilt.");
  });
  post("/quellrecht/:id/aktiv", async (req, res, ctx) => {
    const r = await one("SELECT * FROM hib_quellrecht WHERE id=$1", [req.params.id]);
    if (!r || !ctx.has(r.firma_id, "zahlungsprofil_admin")) return deny(res);
    await q("UPDATE hib_quellrecht SET aktiv=NOT aktiv WHERE id=$1", [r.id]); flashBack(req, res, `${P}/quellen`);
  });
  post("/quellen/test", async (req, res, ctx) => {
    if (!ctx.admin && !ctx.firms("zahlungsprofil_admin").length) return deny(res);
    let ins; try { ins = JSON.parse(req.body.json); } catch (e) { return flashBack(req, res, `${P}/quellen`, "JSON ungültig: " + e.message); }
    const r = await api.submit({ token: req.body.token, instruction: ins });
    flashBack(req, res, `${P}/quellen`, r.error ? `${r.error}: ${r.message}` : null, r.error ? null : `Quittung ${r.receipt_id} (${r.status}${r.duplicate ? ", Wiederholung" : ""})`);
  });

  // ---------- HTTP-API (fuer Quellen ausserhalb dieser Saltcorn-Instanz) ----------
  const tokenOf = (req) => { const a = req.get("Authorization") || ""; const m = a.match(/^Bearer\s+(.+)$/i); return m ? m[1].trim() : req.get("X-Hibiscus-Token") || null; };
  const code = (r) => (!r.error ? 200 : { not_authorized: 403, invalid_instruction: 422, unsupported_version: 400, revision_conflict: 409, already_exported: 409, temporarily_unavailable: 503 }[r.error] || 400);
  const apiRoute = (method, url, fn) => routes.push({ method, url: P + "/api/v1" + url, noCsrf: true, callback: async (req, res) => { try { const r = await fn(req); res.status(code(r)).json(r); } catch (e) { console.error("saltcorn-hibiscus api", e); res.status(503).json({ error: "temporarily_unavailable", message: "Interner Fehler" }); } } });
  apiRoute("post", "/instructions", (req) => api.submit({ token: tokenOf(req), instruction: req.body }));
  apiRoute("get", "/instructions/:source/:obligation/:revision", (req) => api.status({ token: tokenOf(req), source_id: req.params.source, obligation_id: req.params.obligation, revision: Number(req.params.revision) }));
  apiRoute("post", "/instructions/:source/:obligation/:revision/revoke", (req) => api.revoke({ token: tokenOf(req), source_id: req.params.source, obligation_id: req.params.obligation, revision: Number(req.params.revision) }));
};
