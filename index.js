"use strict";
// saltcorn-hibiscus – Uebergabe freigegebener Zahlungsanweisungen an Hibiscus (Datei oder ungesendete XML-RPC-Anlage)
const { detached } = require("./lib/common/db");
const { ensureSchema } = require("./lib/schema");
const ui = require("./lib/ui");
const api = require("./lib/api");
const runs = require("./lib/runs");

module.exports = {
  sc_plugin_api_version: 1,
  plugin_name: "saltcorn-hibiscus",
  onLoad: async () => { await ensureSchema(); },
  routes: ui.routes,
  // Serverseitiger Vertrag PaymentInstruction v1 fuer andere Plugins derselben Instanz
  paymentInstructionApi: api.paymentInstructionApi,
  actions: {
    hibiscus_wartung: { description: "Hibiscus-Übergabe: hängende Übergaben als unklar markieren, Umsätze abgleichen", configFields: [], run: async () => detached(async () => { await ensureSchema(); return { json: await runs.wartung() }; }) },
  },
};
