import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.DB_PATH = "file:data/wedding.legacy-settings-unique.test.db";

const dbPath = process.env.DB_PATH.slice("file:".length);
mkdirSync(dirname(resolve(process.cwd(), dbPath)), { recursive: true });

// Reproduce el esquema ORIGINAL de `settings` (commit ebe6f74), donde el
// UNIQUE estaba declarado a nivel de COLUMNA:
//
//   key TEXT UNIQUE NOT NULL
//
// Esta variante NO la detectaba el regex de la migración (que solo buscaba
// la forma de tabla `, UNIQUE(key)`), por lo que la constraint sobrevivía y
// el registro de un usuario nuevo moría con:
//   UNIQUE constraint failed: settings.key
const setupLegacyDatabase = async () => {
  const client = createClient({ url: process.env.DB_PATH });
  await client.batch([
    { sql: "DROP TABLE IF EXISTS settings", args: [] },
    { sql: "DROP TABLE IF EXISTS users", args: [] },
    {
      sql: `CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        role TEXT DEFAULT 'user',
        slug TEXT UNIQUE NOT NULL,
        email TEXT,
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      args: [],
    },
    {
      sql: `CREATE TABLE settings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT UNIQUE NOT NULL,
        value TEXT,
        updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      args: [],
    },
    {
      sql: "INSERT INTO users (username, password, role, slug) VALUES ('legacy-admin', 'unused', 'admin', 'legacy-admin')",
      args: [],
    },
    {
      sql: "INSERT INTO settings (key, value) VALUES ('total_estimated_guests', '0')",
      args: [],
    },
  ]);
  client.close();
};

await setupLegacyDatabase();
const { default: db, initializationPromise } = await import("../src/db.js");
await initializationPromise;

test.after(async () => {
  await db.run("DELETE FROM users WHERE username = 'legacy-settings-user'");
});

test("migrates legacy column-level UNIQUE(key) to UNIQUE(userId, key)", async () => {
  const tableSql = await db.get(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='settings'",
  );
  const sql = tableSql.sql;

  // La constraint legacy sobre `key` a secas debe haber desaparecido.
  assert.doesNotMatch(sql, /\bkey\s+TEXT\b[^,]*\s+UNIQUE\b/i);
  assert.doesNotMatch(sql, /,\s*UNIQUE\s*\(\s*[`"]?key[`"]?\s*\)/i);
  assert.match(sql, /UNIQUE\s*\(\s*userId\s*,\s*key\s*\)/i);

  // El dato preexistente se conserva, asignado al admin.
  const preserved = await db.get(
    "SELECT userId, key, value FROM settings WHERE key = 'total_estimated_guests'",
  );
  assert.equal(preserved.userId, 1);
  assert.equal(preserved.value, "0");
});

test("a fresh multi-user schema is not mistaken for a legacy one", async () => {
  // Una tabla ya migrada NO debe tener ninguna constraint UNIQUE sobre `key`
  // a secas: el único índice único debe cubrir (userId, key).
  const indexList = await db.all("PRAGMA index_list(settings)");
  const singleColumnKeyIndexes = [];
  for (const indexRow of indexList) {
    if (!indexRow.unique) continue;
    const info = await db.all(`PRAGMA index_info(${JSON.stringify(indexRow.name)})`);
    const cols = info.map((c) => c.name).filter(Boolean);
    if (cols.length === 1 && cols[0] === "key") {
      singleColumnKeyIndexes.push(indexRow.name);
    }
  }
  assert.deepEqual(singleColumnKeyIndexes, []);
});

test("a new user can insert a setting key that already exists for another user", async () => {
  const user = await db.run(
    "INSERT INTO users (username, password, role, slug) VALUES ('legacy-settings-user', 'unused', 'user', 'legacy-settings-user')",
  );

  // Este INSERT es el que reventaba con SQLITE_CONSTRAINT: settings.key.
  await assert.doesNotReject(() =>
    db.run(
      `INSERT INTO settings (userId, key, value, updatedAt)
       VALUES (?, 'total_estimated_guests', '120', CURRENT_TIMESTAMP)
       ON CONFLICT(userId, key) DO UPDATE
         SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
      [user.lastID],
    ),
  );

  // Cada usuario mantiene su propio valor para la misma key.
  const rows = await db.all(
    "SELECT userId, value FROM settings WHERE key = 'total_estimated_guests' AND userId IN (1, ?) ORDER BY userId",
    [user.lastID],
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { userId: 1, value: "0" });
  assert.deepEqual(rows[1], { userId: user.lastID, value: "120" });
});
