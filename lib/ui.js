"use strict";
const { q, one, tx } = require("./common/db");
const H = require("./common/html");
const { ctxOf } = require("./common/org-auth");
const { orgRoutes } = require("./common/org-ui");
const { encrypt } = require("./common/crypto");
const { fmtDe, toCents } = require("./common/money");
const { maskIban, fmtIban, normIban } = require("./common/iban");
const api = require("./api");
const R = require("./runs");
const P = "/hibiscus";
const { esc } = H;
const VIEW = ["zahlungslauf", "zahlungsprofil_admin", "revision"];
const A_ST = { angenommen: ["angenommen", "info"], reserviert: ["reserviert", "primary"], exportiert: ["exportiert", "success"], uebergeben: ["in Hibiscus angelegt", "success"], unklar: ["unklar", "danger"], gesperrt: ["gesperrt (widerrufen)", "dark"], zurueckgezogen: ["zurückgewiesen", "dark"], umsatz_erkannt: ["Umsatz erkannt", "secondary"] };
const L_ST = { entwurf: ["Entwurf", "info"], bestaetigt: ["bestätigt", "primary"], exportiert: ["Datei erzeugt", "success"], uebergabe_laeuft: ["Übergabe läuft", "warning"], angelegt: ["in Hibiscus angelegt", "success"], unklar: ["Übergabe unklar", "danger"], abgebrochen: ["abgebrochen", "dark"] };
const ab = (s) => H.badge(...(A_ST[s] || [s])); const lb = (s) => H.badge(...(L_ST[s] || [s]));
const euro = (v) => (v == null ? "" : fmtDe(toCents(v)) + " €");

function topNav(req, active) {
  return H.nav(P, [["", "Übersicht"], ["/anweisungen", "Anweisungen"], ["/laeufe", "Zahlungsläufe"], ["/protokoll", "Übergabeprotokoll"], ["/profile", "Ziele & Kontoprofile"], ["/quellen", "Quellen"], ["/stammdaten", "Stammdaten"]], active);
}
const page = (req, res, active, title, body) => res.sendWrap(`Hibiscus-Übergabe – ${title}`, topNav(req, active) + `<h3>${esc(title)}</h3>` + body);
const deny = (res, msg = "Keine Berechtigung") => res.status(403).sendWrap("Keine Berechtigung", H.alert(msg));
const flashBack = (req, res, url, err, ok) => { if (req.flash) { if (err) req.flash("danger", err); if (ok) req.flash("success", ok); } res.redirect(url); };
const wrap = (fn) => async (req, res) => {
  if (!req.user || !req.user.id) return res.redirect("/auth/login?dest=" + encodeURIComponent(req.originalUrl));
  try { await fn(req, res, await ctxOf(req)); }
  catch (e) { if (e instanceof R.Fehler || e.code === "23505") return flashBack(req, res, req.get("Referer") || P, e.code === "23505" ? "Konflikt: Datensatz wurde parallel geändert/reserviert" : e.message); console.error("saltcorn-hibiscus", e); res.status(500).sendWrap("Fehler", H.alert("Interner Fehler: " + e.message)); }
};
const routes = [];
const get = (u, fn) => routes.push({ method: "get", url: P + u, callback: wrap(fn) });
const post = (u, fn) => routes.push({ method: "post", url: P + u, callback: wrap(fn) });
const firmsOf = async (ids) => (ids.length ? q("SELECT id, firma_key, name FROM org_firma WHERE id = ANY($1::int[]) ORDER BY firma_key", [ids]) : []);

// ---------- Uebersicht ----------
get("", async (req, res, ctx) => {
  const f = ctx.firms(...VIEW);
  if (!f.length && !ctx.admin) return deny(res, "Ihnen sind keine Zahlungsrechte zugeordnet.");
  const cnt = await q(`SELECT fi.firma_key, a.status, count(*)::int n, sum(a.betrag) s FROM hib_anweisung a JOIN org_firma fi ON fi.id=a.firma_id WHERE a.firma_id = ANY($1::int[]) GROUP BY 1,2 ORDER BY 1`, [f]);
  const keys = [...new Set(cnt.map((c) => c.firma_key))];
  const unk = await q("SELECT l.*, fi.firma_key FROM hib_lauf l JOIN org_firma fi ON fi.id=l.firma_id WHERE l.status IN ('unklar','uebergabe_laeuft') AND l.firma_id = ANY($1::int[])", [f]);
  page(req, res, "", "Übersicht",
    (unk.length ? H.card("Arbeitsliste: ungeklärte Übergaben", H.table([{ label: "Lauf", raw: (l) => `<a href="${P}/lauf/${l.id}">${esc(l.lauf_key)}</a>` }, { label: "Firma", key: "firma_key" }, { label: "Status", raw: (l) => lb(l.status) }, { label: "Summe", key: (l) => euro(l.kontrollsumme) }], unk)) : "") +
    H.card("Zahlungsanweisungen nach Status", H.table([{ label: "Firma", key: "k" }, ...Object.keys(A_ST).map((s) => ({ label: A_ST[s][0], raw: (r) => { const x = cnt.find((c) => c.firma_key === r.k && c.status === s); return x ? `<a href="${P}/anweisungen?status=${s}">${x.n}</a> <small>(${euro(x.s)})</small>` : ""; } }))], keys.map((k) => ({ k })))) +
    `<p class="small text-muted">Dieses Modul legt Aufträge nur als Datei oder ungesendet in Hibiscus an. Die Übermittlung an die Bank (PIN/TAN) erfolgt ausschließlich in Hibiscus. „Umsatz erkannt“ ist ein Hinweis aus dem Kontoumsatz, keine Ausgleichsbuchung.</p>`);
});

// ---------- Anweisungen ----------
get("/anweisungen", async (req, res, ctx) => {
  const f = ctx.firms(...VIEW);
  if (!f.length) return deny(res);
  const st = req.query.status && A_ST[req.query.status] ? req.query.status : null;
  const rows = await q(`SELECT a.*, fi.firma_key, qu.source_key, (SELECT l.lauf_key FROM hib_laufposition lp JOIN hib_lauf l ON l.id=lp.lauf_id WHERE lp.anweisung_id=a.id ORDER BY lp.id DESC LIMIT 1) lauf_key
     FROM hib_anweisung a JOIN org_firma fi ON fi.id=a.firma_id JOIN hib_quelle qu ON qu.id=a.quelle_id WHERE a.firma_id = ANY($1::int[]) AND ($2::text IS NULL OR a.status=$2) ORDER BY a.wunschtermin, a.id DESC LIMIT 500`, [f, st]);
  let h = `<form class="mb-2" method="get"><select name="status" class="form-select d-inline w-auto" onchange="this.form.submit()"><option value="">alle Status</option>${Object.keys(A_ST).map((s) => `<option value="${s}"${s === st ? " selected" : ""}>${A_ST[s][0]}</option>`).join("")}</select></form>`;
  h += H.table([{ label: "Quittung", key: "receipt_key" }, { label: "Quelle / Verpflichtung", key: (a) => `${a.source_key} / ${a.obligation_key} Rev. ${a.revision}` }, { label: "Firma", key: "firma_key" }, { label: "Empfänger", key: "empfaenger_name" },
    { label: "IBAN", key: (a) => fmtIban(a.empfaenger_iban) }, { label: "Betrag", key: (a) => euro(a.betrag) }, { label: "Wunschtermin", key: (a) => H.fmtDate(a.wunschtermin) }, { label: "Zweck", key: "zweck" }, { label: "Status", raw: (a) => ab(a.status) }, { label: "Lauf", key: "lauf_key" },
    { label: "", raw: (a) => (a.status === "angenommen" && ctx.has(a.firma_id, "zahlungslauf") ? H.btnPost(req, `${P}/anweisung/${a.id}/zurueckweisen`, "zurückweisen", "btn-outline-danger btn-sm", { grund: "" }, "Anweisung zurückweisen? Die Quelle erhält den Status rejected.") : "") }], rows);
  // Lauf bilden je Firma
  const lf = await firmsOf(ctx.firms("zahlungslauf"));
  for (const fi of lf) {
    const p = await api.currentProfile(fi.id, "EUR"); const pp = api.profileProblem(p, fi.id);
    const frei = await q("SELECT * FROM hib_anweisung WHERE firma_id=$1 AND status='angenommen' ORDER BY wunschtermin, id", [fi.id]);
    if (!frei.length) continue;
    const body = pp ? H.alert(`Lauf nicht möglich: ${pp}`) :
      `<p>Belastungskonto (fest vorgegeben): <strong>${esc(p.kontoinhaber)} – ${esc(fmtIban(p.iban_norm))}</strong> (${esc(p.konto_key)}), Ziel ${esc(p.ziel_key)}, Modus <strong>${esc(p.modus)}</strong>${p.modus === "Datei" ? " (" + esc(p.pain_profil) + ")" : ""}</p>` +
      H.form(req, `${P}/lauf/bilden`, `<input type="hidden" name="firma_id" value="${fi.id}">` + H.table([{ label: "", raw: (a) => (a.kontoprofil_id === p.id ? `<input type="checkbox" name="ids" value="${a.id}" checked>` : H.badge("anderes Kontoprofil", "warning")) },
        { label: "Empfänger", key: "empfaenger_name" }, { label: "IBAN", key: (a) => fmtIban(a.empfaenger_iban) }, { label: "Betrag", key: (a) => euro(a.betrag) }, { label: "Wunschtermin", key: (a) => H.fmtDate(a.wunschtermin) }, { label: "Zweck", key: "zweck" }], frei) +
        H.input("termin", "Ausführungstermin", vorschlagTermin(frei), { type: "date", required: true }) + `<div class="form-check mb-2"><input class="form-check-input" type="checkbox" name="vorzeitig" value="1" id="vz${fi.id}"><label class="form-check-label" for="vz${fi.id}">Vorzeitige Ausführung vor dem Wunschtermin bestätigen (wird protokolliert)</label></div>`, "Lauf bilden (Anweisungen reservieren)");
    h += H.card(`Neuer Zahlungslauf – ${fi.firma_key}`, body);
  }
  page(req, res, "/anweisungen", "Eingegangene Zahlungsanweisungen", h);
});
post("/anweisung/:id/zurueckweisen", async (req, res, ctx) => {
  await tx(async (c) => {
    const a = await one("SELECT * FROM hib_anweisung WHERE id=$1 FOR UPDATE", [req.params.id], c);
    if (!a || !ctx.has(a.firma_id, "zahlungslauf")) throw new R.Fehler("Keine Berechtigung");
    if (a.status !== "angenommen") throw new R.Fehler("Nur nicht reservierte Anweisungen");
    await q("UPDATE hib_anweisung SET status='zurueckgezogen', status_am=now() WHERE id=$1", [a.id], c);
    await q("INSERT INTO hib_uebergabe(anweisung_id,ereignis,akteur_id,ergebnis,klaerungsnachweis) VALUES($1,'Anweisung zurückgewiesen',$2,'info',$3)", [a.id, ctx.uid, req.body.grund || null], c);
  });
  flashBack(req, res, `${P}/anweisungen`, null, "Anweisung zurückgewiesen.");
});

// Terminvorschlag: fruehester Wunschtermin, fruehestens heute
function vorschlagTermin(frei) { const heute = H.isoDate(new Date()); const w = frei.map((a) => H.isoDate(a.wunschtermin)).filter(Boolean).sort()[0]; return w && w > heute ? w : heute; }
// ---------- Laeufe ----------
post("/lauf/bilden", async (req, res, ctx) => {
  const l = await R.bilden(ctx, { firma_id: req.body.firma_id, termin: req.body.termin, ids: req.body.ids, vorzeitig: req.body.vorzeitig === "1" });
  flashBack(req, res, `${P}/lauf/${l.id}`, null, `Lauf ${l.lauf_key} gebildet. Bitte Kontrollliste prüfen und bestätigen.`);
});
get("/laeufe", async (req, res, ctx) => {
  const f = ctx.firms(...VIEW); if (!f.length) return deny(res);
  const rows = await q("SELECT l.*, fi.firma_key FROM hib_lauf l JOIN org_firma fi ON fi.id=l.firma_id WHERE l.firma_id = ANY($1::int[]) ORDER BY l.id DESC LIMIT 300", [f]);
  page(req, res, "/laeufe", "Zahlungsläufe", H.table([{ label: "Lauf", raw: (l) => `<a href="${P}/lauf/${l.id}">${esc(l.lauf_key)}</a>` }, { label: "Firma", key: "firma_key" }, { label: "Termin", key: (l) => H.fmtDate(l.termin) },
    { label: "Modus", key: "modus" }, { label: "Anzahl", key: "anzahl" }, { label: "Summe", key: (l) => euro(l.kontrollsumme) }, { label: "Status", raw: (l) => lb(l.status) }, { label: "erstellt", key: (l) => H.fmtTs(l.erstellt_am) }], rows));
});
async function laufVisible(ctx, id) { const l = await one("SELECT l.*, fi.firma_key, fi.name AS firma_name FROM hib_lauf l JOIN org_firma fi ON fi.id=l.firma_id WHERE l.id=$1", [id]); return l && ctx.has(l.firma_id, ...VIEW) ? l : null; }
get("/lauf/:id", async (req, res, ctx) => {
  const l = await laufVisible(ctx, req.params.id); if (!l) return deny(res);
  const p = await one("SELECT p.*, b.konto_key, b.iban_norm, b.kontoinhaber, b.bic, z.ziel_key, z.umgebung FROM hib_kontoprofil p JOIN org_bankverbindung b ON b.id=p.bankverbindung_id JOIN hib_ziel z ON z.id=p.ziel_id WHERE p.id=$1", [l.kontoprofil_id]);
  const pos = await R.positionen(l.id);
  const evs = await q("SELECT u.*, us.email FROM hib_uebergabe u LEFT JOIN users us ON us.id=u.akteur_id WHERE u.lauf_id=$1 ORDER BY u.id", [l.id]);
  const may = ctx.has(l.firma_id, "zahlungslauf");
  let h = H.card("Kontrollliste", `<dl class="row mb-0"><dt class="col-sm-3">Lauf</dt><dd class="col-sm-9">${esc(l.lauf_key)} ${lb(l.status)}</dd>
    <dt class="col-sm-3">Firma</dt><dd class="col-sm-9">${esc(l.firma_key)} – ${esc(l.firma_name)}</dd>
    <dt class="col-sm-3">Belastungskonto</dt><dd class="col-sm-9">${esc(p.kontoinhaber)} – ${esc(fmtIban(p.iban_norm))} ${p.bic ? "(" + esc(p.bic) + ")" : ""} · Schlüssel ${esc(p.konto_key)} · Profil Rev. ${p.revision}</dd>
    <dt class="col-sm-3">Ziel / Modus</dt><dd class="col-sm-9">${esc(p.ziel_key)} (${esc(p.umgebung)}) · <strong>${esc(l.modus)}</strong>${l.modus === "Datei" ? " · " + esc(l.pain_profil) : " · Hibiscus-Konto-ID " + esc(p.hib_konto_id)}</dd>
    <dt class="col-sm-3">Termin</dt><dd class="col-sm-9">${H.fmtDate(l.termin)}</dd><dt class="col-sm-3">Anzahl / Summe</dt><dd class="col-sm-9"><strong>${l.anzahl} / ${euro(l.kontrollsumme)}</strong></dd>
    ${l.datei_hash ? `<dt class="col-sm-3">Datei</dt><dd class="col-sm-9">${esc(l.datei_ref)} · SHA-256 <code>${esc(l.datei_hash)}</code></dd>` : ""}
    ${l.zielauftrag_ref ? `<dt class="col-sm-3">Hibiscus-Auftrag</dt><dd class="col-sm-9">${esc(l.zielauftrag_ref)}</dd>` : ""}</dl>`) +
    H.card("Positionen", H.table([{ label: "Nr.", key: "position_nr" }, { label: "End-to-End-ID", key: "end_to_end_id" }, { label: "Empfänger", key: "empfaenger_name" }, { label: "IBAN", key: (x) => fmtIban(x.empfaenger_iban) }, { label: "BIC", key: "empfaenger_bic" },
      { label: "Betrag", key: (x) => euro(x.betrag) }, { label: "Zweck", key: "zweck" }, { label: "Quelle", key: (x) => `${x.source_key} / ${x.obligation_key} R${x.revision}` }, { label: "Status", raw: (x) => ab(x.a_status) + (x.umsatz ? ` <small>${esc(x.umsatz.ref)} ${esc(x.umsatz.datum)}</small>` : "") },
      { label: "", raw: (x) => (may && ["exportiert", "uebergeben"].includes(x.a_status) ? `<details><summary class="small">Umsatz manuell</summary>${H.form(req, `${P}/position/${x.id}/umsatz`, H.input("ref", "Umsatzreferenz (Kontoauszug)", "") + H.input("datum", "Buchungsdatum", "", { type: "date" }) + H.input("betrag", "Betrag", fmtDe(toCents(x.betrag))), "Umsatz erfassen", "btn-outline-secondary btn-sm")}</details>` : "") }], pos));
  let act = "";
  if (may) {
    if (l.status === "entwurf") act += H.form(req, `${P}/lauf/${l.id}/bestaetigen`, `<p>Bitte Anzahl und Summe aus der Kontrollliste zur Bestätigung eintragen.</p><div class="row"><div class="col-md-3">${H.input("anzahl", "Anzahl", "")}</div><div class="col-md-3">${H.input("summe", "Summe (EUR)", "")}</div></div>`, "Lauf bestätigen");
    if (l.status === "bestaetigt" && l.modus === "Datei") act += H.btnPost(req, `${P}/lauf/${l.id}/datei`, "SEPA-Datei erzeugen (festschreiben)", "btn-success");
    if (l.status === "bestaetigt" && l.modus === "RPC") act += H.btnPost(req, `${P}/lauf/${l.id}/rpc`, "Auftrag in Hibiscus anlegen (ungesendet)", "btn-success", {}, "Genau einmal in Hibiscus anlegen? Bei unklarem Ausgang erfolgt kein automatischer Neuversuch.");
    if (["entwurf", "bestaetigt"].includes(l.status)) act += `<details class="mt-2"><summary>Lauf abbrechen</summary>${H.form(req, `${P}/lauf/${l.id}/abbrechen`, H.input("grund", "Begründung", ""), "Abbrechen und Reservierungen freigeben", "btn-outline-danger")}</details>`;
    if (l.status === "unklar") act += H.alert("Übergabe unklar: Bitte in Hibiscus unter dem Konto nach Sammelauftrag/PmtInfId " + l.lauf_key + ", den End-to-End-IDs und der Summe suchen. Kein erneutes Anlegen und kein Datei-Export bis zur dokumentierten Klärung.", "warning") +
      H.form(req, `${P}/lauf/${l.id}/klaeren`, H.input("ergebnis", "Ergebnis des Abgleichs", "", { type: "select", options: [["", "– wählen –"], ["angelegt", "Auftrag ist in Hibiscus vorhanden"], ["nicht_angelegt", "Kein Auftrag in Hibiscus – Ersatzversuch freigeben"]] }) + H.input("zielref", "Hibiscus-Auftrags-ID (falls vorhanden)", "") + H.input("nachweis", "Nachweis (wer, wann, Konto, Referenzen, Summe)", "", { type: "textarea" }), "Klärung dokumentieren", "btn-warning");
    if (["exportiert", "angelegt"].includes(l.status)) act += " " + H.btnPost(req, `${P}/lauf/${l.id}/umsatzabgleich`, "Umsätze aus Hibiscus abgleichen", "btn-outline-primary btn-sm");
  }
  if (l.status === "exportiert") act += ` <a class="btn btn-outline-success btn-sm" href="${P}/lauf/${l.id}/datei">Datei herunterladen (identische Bytes)</a>`;
  h += H.card("Aktionen", act || "<p class=\"text-muted\">Keine Aktionen verfügbar.</p>");
  h += H.card("Übergabeprotokoll", H.table([{ label: "Zeit", key: (e) => H.fmtTs(e.zeit) }, { label: "Versuch", key: "versuch_nr" }, { label: "Ereignis", key: "ereignis" }, { label: "Ergebnis", key: "ergebnis" }, { label: "Akteur", key: "email" }, { label: "Ziel-Ref.", key: "zielauftrag_ref" }, { label: "Fehler / Nachweis", key: (e) => e.fehlerklasse || e.klaerungsnachweis || "" }], evs));
  page(req, res, "/laeufe", `Zahlungslauf ${l.lauf_key}`, h);
});
post("/lauf/:id/bestaetigen", async (req, res, ctx) => { await R.bestaetigen(ctx, req.params.id, req.body); flashBack(req, res, `${P}/lauf/${req.params.id}`, null, "Lauf bestätigt."); });
post("/lauf/:id/abbrechen", async (req, res, ctx) => { await R.abbrechen(ctx, req.params.id, req.body.grund); flashBack(req, res, `${P}/lauf/${req.params.id}`, null, "Lauf abgebrochen."); });
post("/lauf/:id/datei", async (req, res, ctx) => { await R.datei(ctx, req.params.id); flashBack(req, res, `${P}/lauf/${req.params.id}`, null, "SEPA-Datei festgeschrieben. Bitte in Hibiscus importieren und dort prüfen; Bankversand nur in Hibiscus."); });
get("/lauf/:id/datei", async (req, res, ctx) => {
  const l = await laufVisible(ctx, req.params.id); if (!l || !ctx.has(l.firma_id, "zahlungslauf", "revision")) return deny(res);
  const r = await one("SELECT datei_inhalt, datei_ref, datei_hash FROM hib_lauf WHERE id=$1 AND status='exportiert'", [l.id]);
  if (!r || !r.datei_inhalt) return deny(res, "Keine Datei vorhanden");
  await q("INSERT INTO hib_uebergabe(lauf_id,ereignis,akteur_id,request_hash,ergebnis) VALUES($1,'Datei heruntergeladen',$2,$3,'info')", [l.id, ctx.uid, r.datei_hash]);
  res.set("Content-Type", "application/xml"); res.set("Content-Disposition", `attachment; filename="${r.datei_ref}"`); res.send(r.datei_inhalt);
});
post("/lauf/:id/rpc", async (req, res, ctx) => {
  const r = await R.rpcAnlegen(ctx, req.params.id);
  const m = { erfolg: [null, `In Hibiscus angelegt (ungesendet)${r.ref ? ", Auftrag " + r.ref : ""}.`], fehler: [`Nicht angelegt: ${r.msg}`, null], unklar: [`Übergabe unklar: ${r.msg}. Bitte in Hibiscus abgleichen.`, null] }[r.outcome];
  flashBack(req, res, `${P}/lauf/${req.params.id}`, m[0], m[1]);
});
post("/lauf/:id/klaeren", async (req, res, ctx) => { await R.klaeren(ctx, req.params.id, req.body); flashBack(req, res, `${P}/lauf/${req.params.id}`, null, "Klärung dokumentiert."); });
post("/lauf/:id/umsatzabgleich", async (req, res, ctx) => {
  const l = await laufVisible(ctx, req.params.id); if (!l || !ctx.has(l.firma_id, "zahlungslauf")) return deny(res);
  let n; try { n = await R.umsatzAbgleich(l.id); } catch (e) { return flashBack(req, res, `${P}/lauf/${l.id}`, "Abgleich fehlgeschlagen: " + e.message); }
  flashBack(req, res, `${P}/lauf/${l.id}`, null, `${n} Umsatz/Umsätze erkannt.`);
});
post("/position/:id/umsatz", async (req, res, ctx) => {
  await R.umsatzManuell(ctx, req.params.id, req.body);
  const p = await one("SELECT lauf_id FROM hib_laufposition WHERE id=$1", [req.params.id]);
  flashBack(req, res, `${P}/lauf/${p.lauf_id}`, null, "Umsatz erfasst.");
});
get("/protokoll", async (req, res, ctx) => {
  const f = ctx.firms(...VIEW); if (!f.length) return deny(res);
  const rows = await q(`SELECT u.*, us.email, coalesce(l.lauf_key, a.receipt_key) ref, coalesce(l.firma_id, a.firma_id) fid FROM hib_uebergabe u LEFT JOIN hib_lauf l ON l.id=u.lauf_id LEFT JOIN hib_anweisung a ON a.id=u.anweisung_id LEFT JOIN users us ON us.id=u.akteur_id
     WHERE coalesce(l.firma_id, a.firma_id) = ANY($1::int[]) ORDER BY u.id DESC LIMIT 500`, [f]);
  page(req, res, "/protokoll", "Übergabeprotokoll", H.table([{ label: "Zeit", key: (e) => H.fmtTs(e.zeit) }, { label: "Bezug", raw: (e) => (e.lauf_id ? `<a href="${P}/lauf/${e.lauf_id}">${esc(e.ref)}</a>` : esc(e.ref)) }, { label: "Versuch", key: "versuch_nr" },
    { label: "Ereignis", key: "ereignis" }, { label: "Ergebnis", key: "ergebnis" }, { label: "Akteur", key: "email" }, { label: "Ziel-Ref.", key: "zielauftrag_ref" }, { label: "Fehler / Nachweis", key: (e) => e.fehlerklasse || e.klaerungsnachweis || "" }], rows));
});

require("./ui-config")(routes, { get, post, page, deny, flashBack, P });
routes.push(...orgRoutes(P, "Hibiscus-Übergabe", topNav));
module.exports = { routes, topNav };
