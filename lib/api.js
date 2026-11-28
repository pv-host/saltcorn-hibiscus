"use strict";
// Uebergabevertrag PaymentInstruction v1 (serverseitig; auch per HTTP-API erreichbar)
const { q, one, tx } = require("./common/db");
const { sha256, hashJson, randomToken, safeEqual } = require("./common/crypto");
const { normIban, validIban, validBic } = require("./common/iban");
const { isoDate } = require("./common/html");

const STATUS_OUT = { angenommen: "accepted", reserviert: "reserved", exportiert: "exported", uebergeben: "handed_over", unklar: "unclear", gesperrt: "revoked", zurueckgezogen: "rejected", umsatz_erkannt: "booked" };
const EXPORTED = ["exportiert", "uebergeben", "unklar", "umsatz_erkannt"];
const err = (error, message) => ({ error, message });
const FIELDS = ["schema_version", "source_id", "obligation_id", "revision", "company_key", "debtor_account_key", "creditor_name", "creditor_iban", "creditor_bic", "amount", "currency", "remittance", "requested_date", "approval_ref", "approved_at"];

async function authSource(token, source_id) {
  if (!token || !source_id) return null;
  const s = await one("SELECT * FROM hib_quelle WHERE source_key=$1", [String(source_id)]);
  if (!s || !s.aktiv || !s.auth_binding || !s.auth_binding.startsWith("sha256:")) return null;
  return safeEqual(s.auth_binding.slice(7), sha256(String(token))) ? s : null;
}
function hashToken(token) { return "sha256:" + sha256(token); }
function newToken() { return "hib_" + randomToken(32); }

// Aktuelles, bestaetigtes Standardprofil einer Firma
async function currentProfile(firmaId, waehrung = "EUR", c) {
  const rows = await q(`SELECT p.*, b.konto_key, b.iban_norm, b.bic, b.kontoinhaber, b.pruefstatus AS bank_status, b.aktiv AS bank_aktiv, b.inhaber_firma_id, z.ziel_key, z.aktiv AS ziel_aktiv
     FROM hib_kontoprofil p JOIN org_bankverbindung b ON b.id=p.bankverbindung_id JOIN hib_ziel z ON z.id=p.ziel_id
     WHERE p.firma_id=$1 AND p.waehrung=$2 AND p.standard AND p.gueltig_bis IS NULL AND p.bestaetigt_von IS NOT NULL AND p.gueltig_ab<=now()`, [firmaId, waehrung], c);
  return rows.length === 1 ? rows[0] : null;
}
function profileProblem(p, firmaId) {
  if (!p) return "Kein eindeutiges, bestätigtes Standard-Kontoprofil";
  if (p.inhaber_firma_id !== firmaId) return "Kontoinhaberfirma passt nicht";
  if (p.bank_status !== "bestätigt" || !p.bank_aktiv) return "Belastungskonto nicht bestätigt oder inaktiv";
  if (!p.ziel_aktiv) return "Hibiscus-Zielprofil inaktiv";
  return null;
}
function berlinToday() { return isoDate(new Date()); }

function validate(ins) {
  const e = [];
  const s = (k, max, req = true) => { const v = ins[k]; if (v == null || v === "") { if (req) e.push(`${k} fehlt`); return; } if (typeof v !== "string" || v.length > max) e.push(`${k} ungültig`); };
  s("obligation_id", 64); s("company_key", 32); s("debtor_account_key", 64, false); s("creditor_name", 70); s("remittance", 140); s("approval_ref", 200); s("currency", 3);
  if (!Number.isInteger(ins.revision) || ins.revision < 1) e.push("revision muss positive Ganzzahl sein");
  if (ins.obligation_id && !/^[A-Za-z0-9._:\/-]+$/.test(ins.obligation_id)) e.push("obligation_id enthält unzulässige Zeichen");
  if (!validIban(normIban(ins.creditor_iban || ""))) e.push("creditor_iban ungültig");
  if (ins.creditor_bic && !validBic(ins.creditor_bic)) e.push("creditor_bic ungültig");
  if (typeof ins.amount !== "string" || !/^\d{1,12}\.\d{2}$/.test(ins.amount) || Number(ins.amount) <= 0) e.push("amount muss positive Dezimalzeichenfolge mit zwei Nachkommastellen sein");
  if (ins.currency && ins.currency !== "EUR") e.push("nur EUR zulässig");
  if (typeof ins.requested_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(ins.requested_date) || isNaN(new Date(ins.requested_date))) e.push("requested_date ungültig");
  else if (ins.requested_date < berlinToday()) e.push("requested_date liegt in der Vergangenheit");
  if (!ins.approved_at || isNaN(new Date(ins.approved_at))) e.push("approved_at ungültig");
  return e;
}
function normalize(ins) {
  const o = {}; for (const k of FIELDS) o[k] = ins[k] === undefined ? null : ins[k];
  o.creditor_iban = normIban(o.creditor_iban || ""); o.creditor_bic = o.creditor_bic ? String(o.creditor_bic).toUpperCase().replace(/\s/g, "") : null;
  o.approved_at = new Date(o.approved_at).toISOString();
  return o;
}
const receipt = (a, extra = {}) => ({ receipt_id: a.receipt_key, status: STATUS_OUT[a.status], ...extra });

async function submit({ token, instruction }) {
  const ins = instruction || {};
  if (ins.schema_version !== 1) return err("unsupported_version", "schema_version 1 erwartet");
  const src = await authSource(token, ins.source_id);
  if (!src) return err("not_authorized", "Quelle unbekannt, inaktiv oder Token falsch");
  const probs = validate(ins);
  if (probs.length) return err("invalid_instruction", probs.join("; "));
  const n = normalize(ins); const h = hashJson(n);
  try {
    return await tx(async (c) => {
      await q("SELECT pg_advisory_xact_lock(4711004, hashtext($1))", [`${src.id}:${n.obligation_id}`], c);
      const same = await one("SELECT * FROM hib_anweisung WHERE quelle_id=$1 AND obligation_key=$2 AND revision=$3", [src.id, n.obligation_id, n.revision], c);
      if (same) return same.payload_hash === h ? receipt(same, { duplicate: true }) : err("revision_conflict", "Gleiche Revision mit abweichendem Inhalt");
      const active = await one("SELECT * FROM hib_anweisung WHERE quelle_id=$1 AND obligation_key=$2 AND status NOT IN ('gesperrt','zurueckgezogen')", [src.id, n.obligation_id], c);
      if (active) return EXPORTED.includes(active.status) ? err("already_exported", `Revision ${active.revision} bereits übergeben (${active.status})`) : err("revision_conflict", `Revision ${active.revision} ist noch aktiv; vorher widerrufen`);
      const firma = await one("SELECT * FROM org_firma WHERE firma_key=$1 AND aktiv", [n.company_key], c);
      if (!firma || !firma.ist_rechnungseingangsfirma) return err("not_authorized", "Firma unbekannt oder keine eigene Firma");
      const p = await currentProfile(firma.id, n.currency || "EUR", c);
      const pp = profileProblem(p, firma.id);
      if (pp) return err("not_authorized", pp);
      if (n.debtor_account_key && n.debtor_account_key !== p.konto_key) return err("not_authorized", "debtor_account_key entspricht nicht der festen Kontovorgabe");
      const qr = await one("SELECT 1 FROM hib_quellrecht WHERE quelle_id=$1 AND firma_id=$2 AND konto_key=$3 AND aktiv", [src.id, firma.id, p.konto_key], c);
      if (!qr) return err("not_authorized", "Quelle für diese Firma/dieses Konto nicht freigeschaltet");
      if (normIban(p.iban_norm) === n.creditor_iban) return err("invalid_instruction", "Empfänger-IBAN entspricht dem Belastungskonto");
      const a = await one(`INSERT INTO hib_anweisung(quelle_id,obligation_key,revision,firma_id,kontoprofil_id,konto_key,receipt_key,payload_hash,snapshot,empfaenger_name,empfaenger_iban,empfaenger_bic,betrag,waehrung,zweck,wunschtermin,approval_ref,status)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'angenommen') RETURNING *`,
        [src.id, n.obligation_id, n.revision, firma.id, p.id, p.konto_key, `R-${src.source_key.toUpperCase().slice(0, 12)}-${randomToken(9)}`, h,
          JSON.stringify({ ...n, debtor: { konto_key: p.konto_key, iban: p.iban_norm, kontoprofil_id: p.id, kontoprofil_revision: p.revision } }),
          n.creditor_name, n.creditor_iban, n.creditor_bic, n.amount, n.currency || "EUR", n.remittance, n.requested_date, n.approval_ref], c);
      await q("INSERT INTO hib_uebergabe(anweisung_id,ereignis,korrelation,request_hash,ergebnis) VALUES($1,'Anweisung angenommen',$2,$3,'info')", [a.id, `${src.source_key}/${n.obligation_id}/${n.revision}`, h], c);
      return receipt(a);
    });
  } catch (e) {
    if (e.code === "23505") return err("revision_conflict", "Parallele Zustellung; bitte Status abfragen");
    console.error("saltcorn-hibiscus submit", e);
    return err("temporarily_unavailable", "Interner Fehler");
  }
}
async function find(token, { source_id, obligation_id, revision }) {
  const src = await authSource(token, source_id);
  if (!src) return { e: err("not_authorized", "Quelle unbekannt oder Token falsch") };
  const a = await one("SELECT * FROM hib_anweisung WHERE quelle_id=$1 AND obligation_key=$2 AND revision=$3", [src.id, String(obligation_id), Number(revision)]);
  return a ? { a, src } : { e: err("invalid_instruction", "Anweisung unbekannt") };
}
async function status({ token, source_id, obligation_id, revision }) {
  const { a, e } = await find(token, { source_id, obligation_id, revision });
  if (e) return e;
  const pos = await one(`SELECT l.lauf_key, lp.end_to_end_id, l.status AS lauf_status FROM hib_laufposition lp JOIN hib_lauf l ON l.id=lp.lauf_id WHERE lp.anweisung_id=$1 ORDER BY lp.reserviert DESC, lp.id DESC LIMIT 1`, [a.id]);
  return receipt(a, { revision: a.revision, batch_id: pos && pos.lauf_key, end_to_end_id: pos && pos.end_to_end_id, umsatz: a.umsatz || null, status_at: a.status_am });
}
async function revoke({ token, source_id, obligation_id, revision }) {
  const { a, e } = await find(token, { source_id, obligation_id, revision });
  if (e) return e;
  return tx(async (c) => {
    const x = await one("SELECT * FROM hib_anweisung WHERE id=$1 FOR UPDATE", [a.id], c);
    if (x.status === "gesperrt") return receipt(x);
    if (EXPORTED.includes(x.status)) return err("already_exported", "Bereits exportiert/übergeben – nur manuelle Klärung");
    if (x.status === "reserviert") return err("revision_conflict", "In einem Zahlungslauf reserviert – Lauf zuerst abbrechen");
    if (x.status === "zurueckgezogen") return receipt(x);
    const y = await one("UPDATE hib_anweisung SET status='gesperrt', status_am=now() WHERE id=$1 RETURNING *", [x.id], c);
    await q("INSERT INTO hib_uebergabe(anweisung_id,ereignis,ergebnis) VALUES($1,'Anweisung durch Quelle gesperrt (Widerruf)','info')", [x.id], c);
    return receipt(y);
  });
}
const paymentInstructionApi = { version: 1, submit, status, revoke };
module.exports = { paymentInstructionApi, submit, status, revoke, hashToken, newToken, currentProfile, profileProblem, STATUS_OUT, EXPORTED, validate };
