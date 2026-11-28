"use strict";
// hib_* – eigene Tabellen von saltcorn-hibiscus (keine Abhaengigkeit zu idk_*)
const { q } = require("./common/db");
const { ensureOrgSchema } = require("./common/org-schema");
const SQL = [
  `CREATE TABLE IF NOT EXISTS hib_ziel (
     id serial PRIMARY KEY, ziel_key text NOT NULL UNIQUE, bezeichnung text NOT NULL,
     umgebung text NOT NULL DEFAULT 'Test' CHECK (umgebung IN ('Test','Produktion')),
     rpc_url text, rpc_user text, secret_ref text, ca_ref text, tls_pruefen boolean NOT NULL DEFAULT true,
     null_support boolean NOT NULL DEFAULT false, timeout_s integer NOT NULL DEFAULT 30,
     rpc_abnahme_am timestamptz, rpc_abnahme_von integer REFERENCES users(id), aktiv boolean NOT NULL DEFAULT true)`,
  `CREATE TABLE IF NOT EXISTS hib_kontoprofil (
     id serial PRIMARY KEY, firma_id integer NOT NULL REFERENCES org_firma(id), bankverbindung_id integer NOT NULL REFERENCES org_bankverbindung(id),
     ziel_id integer NOT NULL REFERENCES hib_ziel(id), hib_konto_id text, revision integer NOT NULL DEFAULT 1, standard boolean NOT NULL DEFAULT true,
     waehrung text NOT NULL DEFAULT 'EUR', modus text NOT NULL DEFAULT 'Datei' CHECK (modus IN ('Datei','RPC')), pain_profil text NOT NULL DEFAULT 'pain.001.001.03' CHECK (pain_profil IN ('pain.001.001.03','pain.001.001.09')),
     lauf_vier_augen boolean NOT NULL DEFAULT false, gueltig_ab timestamptz NOT NULL DEFAULT now(), gueltig_bis timestamptz,
     erstellt_von integer REFERENCES users(id), bestaetigt_von integer REFERENCES users(id), bestaetigt_am timestamptz,
     CHECK (modus <> 'RPC' OR coalesce(hib_konto_id,'') <> ''))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS hib_kontoprofil_std_u ON hib_kontoprofil(firma_id, waehrung) WHERE standard AND gueltig_bis IS NULL`,
  `CREATE TABLE IF NOT EXISTS hib_quelle (
     id serial PRIMARY KEY, source_key text NOT NULL UNIQUE, bezeichnung text NOT NULL, auth_binding text, schema_version integer NOT NULL DEFAULT 1,
     aktiv boolean NOT NULL DEFAULT true, erstellt_am timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS hib_quellrecht (
     id serial PRIMARY KEY, quelle_id integer NOT NULL REFERENCES hib_quelle(id), firma_id integer NOT NULL REFERENCES org_firma(id), konto_key text NOT NULL,
     aktiv boolean NOT NULL DEFAULT true, erteilt_von integer REFERENCES users(id), erteilt_am timestamptz NOT NULL DEFAULT now(), UNIQUE (quelle_id, firma_id, konto_key))`,
  `CREATE TABLE IF NOT EXISTS hib_anweisung (
     id serial PRIMARY KEY, quelle_id integer NOT NULL REFERENCES hib_quelle(id), obligation_key text NOT NULL, revision integer NOT NULL CHECK (revision > 0),
     firma_id integer NOT NULL REFERENCES org_firma(id), kontoprofil_id integer NOT NULL REFERENCES hib_kontoprofil(id), konto_key text NOT NULL,
     receipt_key text NOT NULL UNIQUE, payload_hash text NOT NULL, snapshot jsonb NOT NULL,
     empfaenger_name text NOT NULL, empfaenger_iban text NOT NULL, empfaenger_bic text,
     betrag numeric(14,2) NOT NULL CHECK (betrag > 0), waehrung text NOT NULL, zweck text NOT NULL, wunschtermin date NOT NULL, approval_ref text NOT NULL,
     status text NOT NULL CHECK (status IN ('angenommen','reserviert','exportiert','uebergeben','unklar','gesperrt','zurueckgezogen','umsatz_erkannt')),
     status_am timestamptz NOT NULL DEFAULT now(), umsatz jsonb, angenommen_am timestamptz NOT NULL DEFAULT now(),
     UNIQUE (quelle_id, obligation_key, revision))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS hib_anweisung_aktiv_u ON hib_anweisung(quelle_id, obligation_key) WHERE status NOT IN ('gesperrt','zurueckgezogen')`,
  `CREATE TABLE IF NOT EXISTS hib_lauf (
     id serial PRIMARY KEY, lauf_key text NOT NULL UNIQUE, firma_id integer NOT NULL REFERENCES org_firma(id), kontoprofil_id integer NOT NULL REFERENCES hib_kontoprofil(id),
     termin date NOT NULL, waehrung text NOT NULL DEFAULT 'EUR', modus text NOT NULL CHECK (modus IN ('Datei','RPC')),
     status text NOT NULL CHECK (status IN ('entwurf','bestaetigt','exportiert','uebergabe_laeuft','angelegt','unklar','abgebrochen')),
     anzahl integer NOT NULL, kontrollsumme numeric(14,2) NOT NULL, datei_ref text, datei_hash text, datei_inhalt bytea, pain_profil text,
     zielauftrag_ref text, erstellt_von integer NOT NULL REFERENCES users(id), erstellt_am timestamptz NOT NULL DEFAULT now(),
     bestaetigt_von integer REFERENCES users(id), bestaetigt_am timestamptz, abbruch_grund text,
     CHECK (NOT (modus='Datei' AND status IN ('uebergabe_laeuft','angelegt','unklar'))), CHECK (NOT (modus='RPC' AND status='exportiert')))`,
  `CREATE TABLE IF NOT EXISTS hib_laufposition (
     id serial PRIMARY KEY, lauf_id integer NOT NULL REFERENCES hib_lauf(id), anweisung_id integer NOT NULL REFERENCES hib_anweisung(id),
     end_to_end_id text NOT NULL UNIQUE, betrag numeric(14,2) NOT NULL, position_nr integer NOT NULL, reserviert boolean NOT NULL DEFAULT true, UNIQUE (lauf_id, position_nr))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS hib_laufposition_res_u ON hib_laufposition(anweisung_id) WHERE reserviert`,
  `CREATE TABLE IF NOT EXISTS hib_uebergabe (
     id serial PRIMARY KEY, lauf_id integer REFERENCES hib_lauf(id), anweisung_id integer REFERENCES hib_anweisung(id), versuch_nr integer NOT NULL DEFAULT 0,
     ereignis text NOT NULL, zeit timestamptz NOT NULL DEFAULT now(), akteur_id integer REFERENCES users(id), korrelation text, request_hash text, zielauftrag_ref text,
     ergebnis text NOT NULL CHECK (ergebnis IN ('absicht','erfolg','fehler','unklar','info')), fehlerklasse text, klaerungsnachweis text)`,
  `CREATE OR REPLACE FUNCTION hib_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'hib_uebergabe ist append-only'; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='hib_uebergabe_ro') THEN
     CREATE TRIGGER hib_uebergabe_ro BEFORE UPDATE OR DELETE ON hib_uebergabe FOR EACH ROW EXECUTE FUNCTION hib_append_only(); END IF; END $$`,
];
let done = false;
async function ensureSchema() {
  if (done) return;
  await ensureOrgSchema();
  await q("SELECT pg_advisory_lock(4711003)");
  try { for (const s of SQL) await q(s); } finally { await q("SELECT pg_advisory_unlock(4711003)"); }
  done = true;
}
module.exports = { ensureSchema };
