"use strict";
// SEPA-Ueberweisungsdatei pain.001 (CCT) fuer den manuellen Import in Hibiscus
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
// SEPA-Zeichensatz (EPC): Umlaute transliterieren, Rest ersetzen
function sepaText(s, max) {
  const t = String(s || "").replace(/Ä/g, "Ae").replace(/Ö/g, "Oe").replace(/Ü/g, "Ue").replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss").replace(/&/g, "+")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9/\-?:().,'+ ]/g, " ").replace(/\s+/g, " ").trim();
  return t.slice(0, max);
}
const refText = (s) => String(s).replace(/[^A-Za-z0-9/\-?:().,'+]/g, "-").slice(0, 35);
const NS = { "pain.001.001.03": "urn:iso:std:iso:20022:tech:xsd:pain.001.001.03", "pain.001.001.09": "urn:iso:std:iso:20022:tech:xsd:pain.001.001.09" };

/** lauf: {lauf_key, termin(YYYY-MM-DD), erstellt_am}, debtor: {name, iban, bic}, pos: [{e2e, betrag("12.34"), name, iban, bic, zweck}] */
function painXml(profil, lauf, debtor, pos) {
  if (!NS[profil]) throw new Error("Unbekanntes SEPA-Profil " + profil);
  const v9 = profil === "pain.001.001.09";
  const sum = pos.reduce((a, p) => a + Math.round(Number(p.betrag) * 100), 0);
  const ctrl = (sum / 100).toFixed(2);
  const creDtTm = new Date(lauf.erstellt_am || Date.now()).toISOString().replace(/\.\d{3}Z$/, "");
  const bic = (b) => (b ? (v9 ? `<FinInstnId><BICFI>${esc(b)}</BICFI></FinInstnId>` : `<FinInstnId><BIC>${esc(b)}</BIC></FinInstnId>`) : `<FinInstnId><Othr><Id>NOTPROVIDED</Id></Othr></FinInstnId>`);
  const reqd = v9 ? `<ReqdExctnDt><Dt>${lauf.termin}</Dt></ReqdExctnDt>` : `<ReqdExctnDt>${lauf.termin}</ReqdExctnDt>`;
  const tx = pos.map((p) => `
      <CdtTrfTxInf>
        <PmtId><EndToEndId>${esc(refText(p.e2e))}</EndToEndId></PmtId>
        <Amt><InstdAmt Ccy="EUR">${Number(p.betrag).toFixed(2)}</InstdAmt></Amt>
        ${p.bic ? `<CdtrAgt>${bic(p.bic)}</CdtrAgt>` : ""}
        <Cdtr><Nm>${esc(sepaText(p.name, 70))}</Nm></Cdtr>
        <CdtrAcct><Id><IBAN>${esc(p.iban)}</IBAN></Id></CdtrAcct>
        <RmtInf><Ustrd>${esc(sepaText(p.zweck, 140))}</Ustrd></RmtInf>
      </CdtTrfTxInf>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="${NS[profil]}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <CstmrCdtTrfInitn>
    <GrpHdr>
      <MsgId>${esc(refText(lauf.lauf_key))}</MsgId>
      <CreDtTm>${creDtTm}</CreDtTm>
      <NbOfTxs>${pos.length}</NbOfTxs>
      <CtrlSum>${ctrl}</CtrlSum>
      <InitgPty><Nm>${esc(sepaText(debtor.name, 70))}</Nm></InitgPty>
    </GrpHdr>
    <PmtInf>
      <PmtInfId>${esc(refText(lauf.lauf_key))}</PmtInfId>
      <PmtMtd>TRF</PmtMtd>
      <NbOfTxs>${pos.length}</NbOfTxs>
      <CtrlSum>${ctrl}</CtrlSum>
      <PmtTpInf><SvcLvl><Cd>SEPA</Cd></SvcLvl></PmtTpInf>
      ${reqd}
      <Dbtr><Nm>${esc(sepaText(debtor.name, 70))}</Nm></Dbtr>
      <DbtrAcct><Id><IBAN>${esc(debtor.iban)}</IBAN></Id></DbtrAcct>
      <DbtrAgt>${bic(debtor.bic)}</DbtrAgt>
      <ChrgBr>SLEV</ChrgBr>${tx}
    </PmtInf>
  </CstmrCdtTrfInitn>
</Document>
`;
}
module.exports = { painXml, sepaText, refText };
