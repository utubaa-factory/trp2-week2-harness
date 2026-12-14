import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Db = DatabaseSync;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS orders (
  order_id     TEXT PRIMARY KEY,
  run_id       TEXT,
  kind         TEXT NOT NULL CHECK (kind IN ('new_product','change')),
  product_id   TEXT NOT NULL,
  input_json   TEXT NOT NULL,
  out_json     TEXT NOT NULL,
  state        TEXT NOT NULL,
  stage        TEXT NOT NULL DEFAULT '',
  note         TEXT NOT NULL DEFAULT '',
  release_json TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS products (
  product_id   TEXT PRIMARY KEY,
  client_name  TEXT NOT NULL,
  first_order  TEXT NOT NULL REFERENCES orders(order_id),
  live_version TEXT,
  created_at   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (
  product_id        TEXT NOT NULL,
  request_id        TEXT NOT NULL,
  kind              TEXT NOT NULL,
  served_by_version TEXT NOT NULL,
  status            TEXT NOT NULL,
  result_json       TEXT NOT NULL,
  received_at       TEXT NOT NULL,
  PRIMARY KEY (product_id, request_id)
);
CREATE TABLE IF NOT EXISTS versions (
  product_id TEXT NOT NULL,
  version    TEXT NOT NULL,
  port       INTEGER,
  state      TEXT NOT NULL,
  info_json  TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (product_id, version)
);
`;

export function openDb(file: string): Db {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  return db;
}
