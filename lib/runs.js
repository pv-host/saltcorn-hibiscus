"use strict";
// Zahlungslaeufe: bilden, bestaetigen, Datei XOR RPC, Klaerung, Abbruch, Umsatzabgleich
const { q, one, tx } = require("./common/db");
const { sha256, hashJson, decrypt } = require("./common/crypto");
const { toCents, fromCents, fmtDe } = require("./common/money");
const { normIban } = require("./common/iban");
const { isoDate } = require("./common/html");
const { painXml } = require("./sepa");
const rpc = require("./xmlrpc");
const api = require("./api");

class Fehler extends Error {}
const must = (c, m) => { if (!c) throw new Fehler(m); };
const ev = (c, o) => q(`INSERT INTO hib_uebergabe(lauf_id,anweisung_id,versuch_nr,ereignis,akteur_id,korrelation,request_hash,zielauftrag_ref,ergebnis,fehlerklasse,klaerungsnachweis)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [o.lauf_id || null, o.anweisung_id || null, o.versuch_nr || 0, o.ereignis, o.akteur_id || null, o.korrelation || null, o.request_hash || null, o.zielauftrag_ref || null, o.ergebnis || "info", o.fehlerklasse || null, o.klaerungsnachweis || null], c);
const deDate = (iso) => { const [y, m, d] = isoDate(iso).split("-"); return `${d}.${m}.${y}`; };

function zielCfg(z) {
  must(z && z.rpc_url, "Zielprofil ohne XML-RPC-Adresse");
  return { url: z.rpc_url, user: z.rpc_user || "admin", password: z.secret_ref ? decrypt(z.secret_ref) : "", ca: z.ca_ref || undefined, tls_pruefen: z.tls_pruefen, timeout_s: z.timeout_s };
}
async function kontenImZiel(z) { const r = await rpc.call(zielCfg(z), "hibiscus.xmlrpc.konto.find", []); return Array.isArray(r) ? r : []; }

// Konto-Zuordnung erneut pruefen (bei Laufbildung, Bestaetigung und Uebergabe)
async function checkProfile(c, lauf) {
  const p = await api.currentProfile(lauf.firma_id, lauf.waehrung, c);
  const pp = api.profileProblem(p, lauf.firma_id);
  must(!pp, "Übergabe blockiert: " + pp);
  must(p.id === lauf.kontoprofil_id, "Übergabe blockiert: Kontoprofil wurde nach Laufbildung geändert – Lauf abbrechen und neu bilden");
  return p;
}

async function bilden(ctx, { firma_id, termin, ids, vorzeitig }) {
  firma_id = Number(firma_id);
  must(ctx.has(firma_id, "zahlungslauf"), "Kein Recht Zahlungslauf für diese Firma");
  must(/^\d{4}-\d{2}-\d{2}$/.test(termin || "") && termin >= isoDate(new Date()), "Ausführungstermin ungültig oder in der Vergangenheit");
  ids = (Array.isArray(ids) ? ids : [ids]).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  must(ids.length, "Keine Anweisungen ausgewählt");
  return tx(async (c) => {
    const p = await api.currentProfile(firma_id, "EUR", c);
    const pp = api.profileProblem(p, firma_id); must(!pp, pp);
    const rows = await q("SELECT * FROM hib_anweisung WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE", [ids], c);
    const frueh = [];
    must(rows.length === ids.length, "Anweisungen nicht gefunden");
    for (const a of rows) {
      must(a.firma_id === firma_id, "Anweisung einer anderen Firma");
      must(a.status === "angenommen", `Anweisung ${a.receipt_key} ist nicht frei (${a.status})`);
      must(a.kontoprofil_id === p.id && a.konto_key === p.konto_key, `Anweisung ${a.receipt_key}: Kontoprofil geändert – erst neu zuordnen`);
      // Vorzeitige Ausfuehrung (vor dem Wunschtermin der Quelle) nur mit ausdruecklicher Bestaetigung
      if (isoDate(a.wunschtermin) > termin) { must(vorzeitig, `Anweisung ${a.receipt_key}: Wunschtermin ${isoDate(a.wunschtermin)} liegt nach dem Lauftermin – vorzeitige Ausführung ausdrücklich bestätigen`); frueh.push(a.receipt_key); }
    }
    const seq = await one("SELECT nextval('hib_lauf_id_seq')::int AS id", [], c);
    const key = `HIB-${termin.replace(/-/g, "")}-${String(seq.id).padStart(5, "0")}`;
    const sum = rows.reduce((s, a) => s + toCents(a.betrag), 0);
    const l = await one(`INSERT INTO hib_lauf(id,lauf_key,firma_id,kontoprofil_id,termin,waehrung,modus,status,anzahl,kontrollsumme,pain_profil,erstellt_von) VALUES($1,$2,$3,$4,$5,'EUR',$6,'entwurf',$7,$8,$9,$10) RETURNING *`,
      [seq.id, key, firma_id, p.id, termin, p.modus, rows.length, fromCents(sum), p.pain_profil, ctx.uid], c);
    let nr = 0;
    for (const a of rows) {
      nr++;
      await q("INSERT INTO hib_laufposition(lauf_id,anweisung_id,end_to_end_id,betrag,position_nr) VALUES($1,$2,$3,$4,$5)", [l.id, a.id, `${key}-${String(nr).padStart(3, "0")}`, a.betrag, nr], c);
      await q("UPDATE hib_anweisung SET status='reserviert', status_am=now() WHERE id=$1", [a.id], c);
    }
    await ev(c, { lauf_id: l.id, ereignis: `Lauf gebildet (${rows.length} Pos., ${fmtDe(sum)} EUR, Modus ${p.modus})`, akteur_id: ctx.uid, korrelation: key });
    if (frueh.length) await ev(c, { lauf_id: l.id, ereignis: `Vorzeitige Ausführung bestätigt für ${frueh.length} Anweisung(en): ${frueh.join(", ")}`, akteur_id: ctx.uid, korrelation: key });
    return l;
  });
}
async function lockLauf(c, id) { const l = await one("SELECT * FROM hib_lauf WHERE id=$1 FOR UPDATE", [id], c); must(l, "Lauf nicht gefunden"); return l; }
async function positionen(laufId, c) {
  return q(`SELECT lp.*, a.empfaenger_name, a.empfaenger_iban, a.empfaenger_bic, a.zweck, a.receipt_key, a.obligation_key, a.revision, a.wunschtermin, a.status AS a_status, a.umsatz, qu.source_key
    FROM hib_laufposition lp JOIN hib_anweisung a ON a.id=lp.anweisung_id JOIN hib_quelle qu ON qu.id=a.quelle_id WHERE lp.lauf_id=$1 ORDER BY lp.position_nr`, [laufId], c);
}
async function bestaetigen(ctx, id, { anzahl, summe }) {
  return tx(async (c) => {
    const l = await lockLauf(c, id);
    must(ctx.has(l.firma_id, "zahlungslauf"), "Kein Recht Zahlungslauf");
    must(l.status === "entwurf", "Lauf ist nicht im Entwurf");
    const p = await checkProfile(c, l);
    if (p.lauf_vier_augen) must(l.erstellt_von !== ctx.uid, "Vier-Augen-Prinzip: Bestätigung durch eine andere Person");
    must(Number(anzahl) === l.anzahl && toCents(summe) === toCents(l.kontrollsumme), "Kontrollangaben (Anzahl/Summe) stimmen nicht mit dem Lauf überein");
    await q("UPDATE hib_lauf SET status='bestaetigt', bestaetigt_von=$2, bestaetigt_am=now() WHERE id=$1", [l.id, ctx.uid], c);
    await ev(c, { lauf_id: l.id, ereignis: "Lauf bestätigt (Kontrollliste geprüft)", akteur_id: ctx.uid, korrelation: l.lauf_key });
  });
}
async function abbrechen(ctx, id, grund) {
  must(grund && grund.trim().length >= 5, "Begründung erforderlich");
  return tx(async (c) => {
    const l = await lockLauf(c, id);
    must(ctx.has(l.firma_id, "zahlungslauf"), "Kein Recht Zahlungslauf");
    must(["entwurf", "bestaetigt"].includes(l.status), "Nur nicht übergebene Läufe können abgebrochen werden");
    const ex = await one("SELECT count(*)::int n FROM hib_uebergabe WHERE lauf_id=$1 AND ergebnis='absicht'", [l.id], c);
    must(!ex.n || l.status === "bestaetigt", "Lauf hatte bereits einen Übergabeversuch");
    const ids = (await q("SELECT anweisung_id FROM hib_laufposition WHERE lauf_id=$1 AND reserviert", [l.id], c)).map((r) => r.anweisung_id);
    await q("UPDATE hib_laufposition SET reserviert=false WHERE lauf_id=$1", [l.id], c);
    await q("UPDATE hib_anweisung SET status='angenommen', status_am=now() WHERE id = ANY($1::int[]) AND status='reserviert'", [ids], c);
    await q("UPDATE hib_lauf SET status='abgebrochen', abbruch_grund=$2 WHERE id=$1", [l.id, grund], c);
    await ev(c, { lauf_id: l.id, ereignis: "Lauf abgebrochen, Reservierungen freigegeben", akteur_id: ctx.uid, klaerungsnachweis: grund });
  });
}
async function datei(ctx, id) {
  return tx(async (c) => {
    const l = await lockLauf(c, id);
    must(ctx.has(l.firma_id, "zahlungslauf"), "Kein Recht Zahlungslauf");
    if (l.status === "exportiert") return l; // gleiche Bytes
    must(l.modus === "Datei", "Lauf ist für automatische Anlage festgeschrieben – kein Datei-Export");
    must(l.status === "bestaetigt", "Lauf muss bestätigt sein");
    const p = await checkProfile(c, l);
    const pos = await positionen(l.id, c);
    const xml = painXml(l.pain_profil || p.pain_profil, { lauf_key: l.lauf_key, termin: isoDate(l.termin), erstellt_am: new Date() }, { name: p.kontoinhaber, iban: p.iban_norm, bic: p.bic },
      pos.map((x) => ({ e2e: x.end_to_end_id, betrag: x.betrag, name: x.empfaenger_name, iban: x.empfaenger_iban, bic: x.empfaenger_bic, zweck: x.zweck })));
    const buf = Buffer.from(xml, "utf8"); const h = sha256(buf);
    const f = await one("SELECT firma_key FROM org_firma WHERE id=$1", [l.firma_id], c);
    const name = `${l.lauf_key}_${f.firma_key}_${l.pain_profil}.xml`;
    await q("UPDATE hib_lauf SET status='exportiert', datei_inhalt=$2, datei_hash=$3, datei_ref=$4 WHERE id=$1", [l.id, buf, h, name], c);
    await q("UPDATE hib_anweisung SET status='exportiert', status_am=now() WHERE id IN (SELECT anweisung_id FROM hib_laufposition WHERE lauf_id=$1)", [l.id], c);
    await ev(c, { lauf_id: l.id, ereignis: `SEPA-Datei festgeschrieben (${name})`, akteur_id: ctx.uid, korrelation: l.lauf_key, request_hash: h, ergebnis: "erfolg" });
    return { ...l, status: "exportiert" };
  });
}
// Automatische Anlage in Hibiscus: Absicht festschreiben, dann genau ein create
async function rpcAnlegen(ctx, id) {
  const prep = await tx(async (c) => {
    const l = await lockLauf(c, id);
    must(ctx.has(l.firma_id, "zahlungslauf"), "Kein Recht Zahlungslauf");
    must(l.modus === "RPC", "Lauf ist für Datei-Export festgeschrieben");
    must(l.status === "bestaetigt", l.status === "unklar" ? "Übergabe unklar – erst in Hibiscus abgleichen und Klärung dokumentieren" : "Lauf muss bestätigt sein");
    const p = await checkProfile(c, l);
    const z = await one("SELECT * FROM hib_ziel WHERE id=$1", [p.ziel_id], c);
    must(z.aktiv && z.rpc_url, "Zielprofil inaktiv oder ohne RPC");
    must(z.umgebung === "Test" || z.rpc_abnahme_am, "Produktivziel ohne dokumentierte RPC-Abnahme – nur Dateimodus");
    const pos = await positionen(l.id, c);
    const auftrag = { name: `${l.lauf_key}`.slice(0, 35), konto: String(p.hib_konto_id), termin: deDate(l.termin), pmtinfid: l.lauf_key,
      buchungen: pos.map((x) => ({ betrag: fmtDe(toCents(x.betrag)).replace(/\./g, ""), blz: x.empfaenger_bic || "", kontonummer: x.empfaenger_iban, name: x.empfaenger_name.slice(0, 70), verwendungszweck: x.zweck.slice(0, 140), endtoendid: x.end_to_end_id })) };
    const nr = (await one("SELECT coalesce(max(versuch_nr),0)+1 AS n FROM hib_uebergabe WHERE lauf_id=$1", [l.id], c)).n;
    const h = hashJson(auftrag);
    await q("UPDATE hib_lauf SET status='uebergabe_laeuft' WHERE id=$1", [l.id], c);
    await ev(c, { lauf_id: l.id, versuch_nr: nr, ereignis: "Übergabeabsicht festgeschrieben (sepasammelueberweisung.create)", akteur_id: ctx.uid, korrelation: l.lauf_key, request_hash: h, ergebnis: "absicht" });
    return { l, z, auftrag, nr, h };
  });
  const { l, z, auftrag, nr, h } = prep;
  let res, outcome, msg, ref = null;
  try {
    res = await rpc.call(zielCfg(z), "hibiscus.xmlrpc.sepasammelueberweisung.create", [auftrag]);
    if (z.null_support) { if (res == null || res === "") outcome = "erfolg"; else { outcome = "fehler"; msg = String(res).slice(0, 500); } }
    else if (res != null && String(res).trim() !== "") { outcome = "erfolg"; ref = String(res).slice(0, 100); }
    else { outcome = "unklar"; msg = "Leere Antwort trotz xmlrpc.supports.null=false"; }
  } catch (e) {
    if (e.fault) { outcome = "fehler"; msg = `Hibiscus lehnte ab: ${e.message}`.slice(0, 500); }
    else if (e.sent === false) { outcome = "fehler"; msg = `Ziel nicht erreicht: ${e.message}`; }
    else { outcome = "unklar"; msg = e.message; }
  }
  await tx(async (c) => {
    if (outcome === "erfolg") {
      await q("UPDATE hib_lauf SET status='angelegt', zielauftrag_ref=$2 WHERE id=$1", [l.id, ref], c);
      await q("UPDATE hib_anweisung SET status='uebergeben', status_am=now() WHERE id IN (SELECT anweisung_id FROM hib_laufposition WHERE lauf_id=$1)", [l.id], c);
      await ev(c, { lauf_id: l.id, versuch_nr: nr, ereignis: "In Hibiscus angelegt (ungesendet)", korrelation: l.lauf_key, request_hash: h, zielauftrag_ref: ref, ergebnis: "erfolg" });
    } else if (outcome === "fehler") {
      await q("UPDATE hib_lauf SET status='bestaetigt' WHERE id=$1", [l.id], c);
      await ev(c, { lauf_id: l.id, versuch_nr: nr, ereignis: "Übergabe fehlgeschlagen (kein Auftrag angelegt)", korrelation: l.lauf_key, request_hash: h, ergebnis: "fehler", fehlerklasse: msg });
    } else {
      await q("UPDATE hib_lauf SET status='unklar' WHERE id=$1", [l.id], c);
      await q("UPDATE hib_anweisung SET status='unklar', status_am=now() WHERE id IN (SELECT anweisung_id FROM hib_laufposition WHERE lauf_id=$1)", [l.id], c);
      await ev(c, { lauf_id: l.id, versuch_nr: nr, ereignis: "Übergabe unklar – kein automatischer Neuversuch", korrelation: l.lauf_key, request_hash: h, ergebnis: "unklar", fehlerklasse: msg });
    }
  });
  return { outcome, msg, ref };
}
// Klaerung eines unklaren Laufs nach Abgleich in Hibiscus
async function klaeren(ctx, id, { ergebnis, nachweis, zielref }) {
  must(nachweis && nachweis.trim().length >= 10, "Nachweis des Abgleichs (Konto, Laufreferenz, Positionen, Summe) erforderlich");
  return tx(async (c) => {
    const l = await lockLauf(c, id);
    must(ctx.has(l.firma_id, "zahlungslauf"), "Kein Recht Zahlungslauf");
    must(l.status === "unklar", "Lauf ist nicht unklar");
    if (ergebnis === "angelegt") {
      await q("UPDATE hib_lauf SET status='angelegt', zielauftrag_ref=coalesce($2,zielauftrag_ref) WHERE id=$1", [l.id, zielref || null], c);
      await q("UPDATE hib_anweisung SET status='uebergeben', status_am=now() WHERE id IN (SELECT anweisung_id FROM hib_laufposition WHERE lauf_id=$1)", [l.id], c);
    } else if (ergebnis === "nicht_angelegt") {
      await q("UPDATE hib_lauf SET status='bestaetigt' WHERE id=$1", [l.id], c);
      await q("UPDATE hib_anweisung SET status='reserviert', status_am=now() WHERE id IN (SELECT anweisung_id FROM hib_laufposition WHERE lauf_id=$1)", [l.id], c);
    } else throw new Fehler("Ergebnis wählen");
    await ev(c, { lauf_id: l.id, ereignis: ergebnis === "angelegt" ? "Klärung: Auftrag in Hibiscus vorhanden" : "Klärung: kein Auftrag in Hibiscus – Ersatzversuch freigegeben", akteur_id: ctx.uid, zielauftrag_ref: zielref || null, ergebnis: "info", klaerungsnachweis: nachweis });
  });
}
// Haengende Uebergaben nach Neustart/Abbruch als unklar markieren
async function wartung() {
  const rows = await q(`SELECT l.id FROM hib_lauf l JOIN hib_kontoprofil p ON p.id=l.kontoprofil_id JOIN hib_ziel z ON z.id=p.ziel_id
     WHERE l.status='uebergabe_laeuft' AND (SELECT max(zeit) FROM hib_uebergabe u WHERE u.lauf_id=l.id AND u.ergebnis='absicht') < now() - make_interval(secs => z.timeout_s + 120)`);
  for (const r of rows) await tx(async (c) => {
    const l = await lockLauf(c, r.id); if (l.status !== "uebergabe_laeuft") return;
    await q("UPDATE hib_lauf SET status='unklar' WHERE id=$1", [l.id], c);
    await q("UPDATE hib_anweisung SET status='unklar', status_am=now() WHERE id IN (SELECT anweisung_id FROM hib_laufposition WHERE lauf_id=$1)", [l.id], c);
    await ev(c, { lauf_id: l.id, ereignis: "Übergabeversuch ohne Ergebnis (Abbruch/Neustart) – unklar", ergebnis: "unklar", fehlerklasse: "kein Ergebnis" });
  });
  let um = 0; try { um = await umsatzAbgleichAlle(); } catch (_) {}
  return { unklar: rows.length, umsatz: um };
}
// Umsatz erkannt: Hinweis fuer die Quelle, KEIN "bezahlt"
async function setUmsatz(c, pos, u, akteur) {
  u = { ...u, datum: isoDate(u.datum) || null }; // Hibiscus liefert dd.mm.yyyy
  await q("UPDATE hib_anweisung SET status='umsatz_erkannt', status_am=now(), umsatz=$2 WHERE id=$1 AND status IN ('exportiert','uebergeben')", [pos.anweisung_id, JSON.stringify(u)], c);
  await ev(c, { lauf_id: pos.lauf_id, anweisung_id: pos.anweisung_id, ereignis: `Kontoumsatz erkannt (${u.quelle})`, akteur_id: akteur || null, zielauftrag_ref: u.ref, ergebnis: "info" });
}
async function umsatzAbgleich(laufId) {
  const l = await one("SELECT l.*, p.hib_konto_id, p.ziel_id FROM hib_lauf l JOIN hib_kontoprofil p ON p.id=l.kontoprofil_id WHERE l.id=$1", [laufId]);
  if (!l || !["exportiert", "angelegt"].includes(l.status) || !l.hib_konto_id) return 0;
  const z = await one("SELECT * FROM hib_ziel WHERE id=$1", [l.ziel_id]);
  if (!z || !z.aktiv || !z.rpc_url) return 0;
  const offen = (await positionen(l.id)).filter((p) => ["exportiert", "uebergeben"].includes(p.a_status));
  if (!offen.length) return 0;
  const von = new Date(new Date(l.termin).getTime() - 5 * 864e5);
  const ums = await rpc.call(zielCfg(z), "hibiscus.xmlrpc.umsatz.list", [{ konto_id: String(l.hib_konto_id), "datum:min": deDate(von) }]);
  let n = 0;
  for (const p of offen) {
    const hit = (ums || []).find((u) => String(u.zweck_raw || u.zweck || "").replace(/\s/g, "").includes(p.end_to_end_id) && toCents(u.betrag) === -toCents(p.betrag));
    if (hit) { await tx((c) => setUmsatz(c, p, { quelle: "hibiscus", ref: `UMSATZ-${hit.id}`, datum: hit.datum, betrag: fromCents(-toCents(hit.betrag)), e2e: p.end_to_end_id })); n++; }
  }
  return n;
}
async function umsatzAbgleichAlle() {
  const ls = await q("SELECT id FROM hib_lauf WHERE status IN ('exportiert','angelegt') AND termin > now() - interval '60 days'");
  let n = 0; for (const l of ls) { try { n += await umsatzAbgleich(l.id); } catch (_) {} }
  return n;
}
async function umsatzManuell(ctx, posId, { ref, datum, betrag }) {
  must(ref && datum && toCents(betrag) > 0, "Umsatzreferenz, Buchungsdatum und Betrag erforderlich");
  return tx(async (c) => {
    const p = await one("SELECT lp.*, l.firma_id, a.status AS a_status FROM hib_laufposition lp JOIN hib_lauf l ON l.id=lp.lauf_id JOIN hib_anweisung a ON a.id=lp.anweisung_id WHERE lp.id=$1 FOR UPDATE OF a", [posId], c);
    must(p && ctx.has(p.firma_id, "zahlungslauf"), "Kein Recht");
    must(["exportiert", "uebergeben"].includes(p.a_status), "Position ist nicht übergeben");
    must(toCents(betrag) === toCents(p.betrag), "Betrag weicht vom Auftrag ab – Teilzahlungen in der Quelle ausgleichen");
    await setUmsatz(c, p, { quelle: "manuell", ref, datum, betrag: fromCents(toCents(betrag)), e2e: p.end_to_end_id }, ctx.uid);
  });
}
module.exports = { Fehler, bilden, bestaetigen, abbrechen, datei, rpcAnlegen, klaeren, wartung, umsatzAbgleich, umsatzManuell, positionen, kontenImZiel, zielCfg };
