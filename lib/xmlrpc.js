"use strict";
// Minimaler XML-RPC-Client fuer Hibiscus (HTTPS, Basic-Auth, Zertifikatspruefung)
const https = require("https");
const http = require("http");
const { XMLParser } = require("fast-xml-parser");
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

function val(v) {
  if (v === null || v === undefined) return "<value><nil/></value>";
  if (typeof v === "boolean") return `<value><boolean>${v ? 1 : 0}</boolean></value>`;
  if (typeof v === "number" && Number.isInteger(v)) return `<value><int>${v}</int></value>`;
  if (typeof v === "number") return `<value><double>${v}</double></value>`;
  if (Array.isArray(v)) return `<value><array><data>${v.map(val).join("")}</data></array></value>`;
  if (typeof v === "object") return `<value><struct>${Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `<member><name>${esc(k)}</name>${val(x)}</member>`).join("")}</struct></value>`;
  return `<value><string>${esc(v)}</string></value>`;
}
const body = (method, params) => `<?xml version="1.0" encoding="UTF-8"?><methodCall><methodName>${esc(method)}</methodName><params>${params.map((p) => `<param>${val(p)}</param>`).join("")}</params></methodCall>`;

const parser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: false, processEntities: true, isArray: (n) => ["member", "param"].includes(n) || n === "value" });
function dec(node) {
  if (node == null) return null;
  if (Array.isArray(node)) node = node[0];
  if (typeof node === "string") return node;
  if ("nil" in node || "ex:nil" in node) return null;
  if ("string" in node) return String(node.string ?? "");
  if ("int" in node || "i4" in node || "i8" in node || "ex:i8" in node) return Number(node.int ?? node.i4 ?? node.i8 ?? node["ex:i8"]);
  if ("double" in node) return Number(node.double);
  if ("boolean" in node) return String(node.boolean).trim() === "1";
  if ("dateTime.iso8601" in node) return String(node["dateTime.iso8601"]);
  if ("base64" in node) return Buffer.from(String(node.base64), "base64");
  if ("array" in node) { const d = node.array && node.array.data; return d && d.value ? d.value.map((x) => dec(x)) : []; }
  if ("struct" in node) { const o = {}; for (const m of (node.struct && node.struct.member) || []) o[m.name] = dec(m.value); return o; }
  const keys = Object.keys(node); return keys.length ? null : "";
}
class RpcFault extends Error { constructor(code, msg) { super(msg); this.code = code; this.fault = true; } }
class RpcUnklar extends Error { constructor(msg) { super(msg); this.unklar = true; } }

// Ergebnis: Wert | wirft RpcFault (Hibiscus hat abgelehnt) | wirft Error mit .sent=false (nicht erreicht) | RpcUnklar (Ausgang unbekannt)
function call(cfg, method, params = []) {
  const u = new URL(cfg.url);
  const data = Buffer.from(body(method, params), "utf8");
  const lib = u.protocol === "https:" ? https : http;
  const opts = { method: "POST", hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), path: u.pathname + u.search,
    headers: { "Content-Type": "text/xml; charset=utf-8", "Content-Length": data.length, Authorization: "Basic " + Buffer.from(`${cfg.user || "admin"}:${cfg.password || ""}`).toString("base64") },
    rejectUnauthorized: cfg.tls_pruefen !== false, ca: cfg.ca || undefined, timeout: (cfg.timeout_s || 30) * 1000 };
  return new Promise((resolve, reject) => {
    let sent = false;
    const rq = lib.request(opts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const txt = Buffer.concat(chunks).toString("utf8");
        if (res.statusCode === 401 || res.statusCode === 403) return reject(Object.assign(new Error(`HTTP ${res.statusCode}: Zugang abgelehnt`), { sent: false, auth: true }));
        if (res.statusCode !== 200) return reject(new RpcUnklar(`HTTP ${res.statusCode}`));
        try {
          const x = parser.parse(txt).methodResponse;
          if (!x) throw new Error("keine methodResponse");
          if (x.fault) { const f = dec(x.fault.value); return reject(new RpcFault(f && f.faultCode, (f && f.faultString) || "Fault")); }
          resolve(dec(x.params && x.params.param && x.params.param[0] && x.params.param[0].value));
        } catch (e) { reject(new RpcUnklar("Antwort nicht auswertbar: " + e.message)); }
      });
      res.on("error", (e) => reject(new RpcUnklar(e.message)));
    });
    rq.on("timeout", () => { rq.destroy(new Error("Zeitüberschreitung")); });
    rq.on("error", (e) => {
      if (!sent && ["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID"].includes(e.code))
        return reject(Object.assign(new Error(`nicht erreicht: ${e.code}`), { sent: false }));
      reject(sent ? new RpcUnklar(e.message) : Object.assign(new Error(e.message), { sent: false }));
    });
    rq.on("socket", (s) => s.on(u.protocol === "https:" ? "secureConnect" : "connect", () => {}));
    rq.end(data, () => { sent = true; });
  });
}
module.exports = { call, body, RpcFault, RpcUnklar, _dec: dec, _parser: parser };
