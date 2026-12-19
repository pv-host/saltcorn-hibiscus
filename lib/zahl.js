"use strict";
// Deutsche Zahlendarstellung: "." als Tausendertrennzeichen, "," als Dezimaltrennzeichen.
// Als Saltcorn-Feldansichten (fieldviews) für Float-Felder – in jeder Ansicht frei wählbar.
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function format(v, min = 2, max = 2) {
  if (v == null || v === "") return "";
  const n = typeof v === "number" ? v : Number(v);
  if (isNaN(n)) return String(v);
  const neg = n < 0;
  const f = Math.abs(n).toFixed(max);
  let [i, d = ""] = f.split(".");
  while (d.length > min && d.endsWith("0")) d = d.slice(0, -1);
  i = i.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return (neg ? "-" : "") + i + (d ? "," + d : "");
}
// Eingabe lesen: "1.234,56", "1234,56", "1234.56", "-12,5", "1 234,56 €"
function parse(v) {
  if (v == null) return undefined;
  if (typeof v === "number") return v;
  let s = String(v).trim().replace(/[\s€]|EUR/gi, "");
  if (!s) return null;
  const neg = /^-|-$/.test(s); s = s.replace(/-/g, "");
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, ""); // "1.234" = eintausendzweihundertvierunddreißig
  if (!/^\d*\.?\d+$/.test(s)) return undefined;
  const n = Number(s);
  return isNaN(n) ? undefined : neg ? -n : n;
}
const fieldviews = {
  hibiscus_betrag: {
    type: "Float", isEdit: false, description: "Betrag deutsch: 1.234,56 (immer 2 Nachkommastellen)",
    run: (v) => (v == null || v === "" ? "" : `<span class="text-nowrap">${esc(format(v, 2, 2))}</span>`),
  },
  hibiscus_tag: {
    type: "Date", isEdit: false, description: "Datum als TT.MM.JJJJ (ohne Uhrzeit)",
    run: (v) => esc(tagDE(v)),
  },
};
// Datum (Date oder ISO-Text) als TT.MM.JJJJ, Kalendertag in Europe/Berlin
function tagDE(v) {
  if (v == null || v === "") return "";
  let iso = String(v).slice(0, 10);
  if (v instanceof Date || (typeof v === "string" && /T/.test(v))) { const d = new Date(v); if (!isNaN(d)) iso = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(d); }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso); return m ? `${m[3]}.${m[2]}.${m[1]}` : "";
}
module.exports = { format, parse, fieldviews, tagDE };
