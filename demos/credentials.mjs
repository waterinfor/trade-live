import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const databasePath = process.env.TRADE_CREDENTIALS_DB ??
  fileURLToPath(new URL('../data/credentials/exchanges.sqlite', import.meta.url));
const masterPath = process.env.TRADE_CREDENTIALS_KEY_FILE ??
  join(homedir(), '.config', 'trade-live', 'credentials.key');

export function openCredentials(path = databasePath, keyFile = masterPath) {
  mkdirSync(dirname(path), {recursive: true, mode: 0o700});
  const db = new DatabaseSync(path);
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS exchange_credentials(
      exchange TEXT PRIMARY KEY, iv BLOB NOT NULL, tag BLOB NOT NULL,
      ciphertext BLOB NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;`);
  const select = db.prepare('SELECT iv, tag, ciphertext, updated_at FROM exchange_credentials WHERE exchange=?');
  const upsert = db.prepare(`INSERT INTO exchange_credentials VALUES(?,?,?,?,?)
    ON CONFLICT(exchange) DO UPDATE SET iv=excluded.iv, tag=excluded.tag,
    ciphertext=excluded.ciphertext, updated_at=excluded.updated_at`);

  function readKey(create = false) {
    let key;
    try {
      key = readFileSync(keyFile);
    } catch (err) {
      if (!create || err.code !== 'ENOENT') throw err;
      // An existing database with a missing key cannot be recovered by generating a new one.
      if (db.prepare('SELECT 1 FROM exchange_credentials LIMIT 1').get()) throw err;
      mkdirSync(dirname(keyFile), {recursive: true, mode: 0o700});
      try { writeFileSync(keyFile, randomBytes(32), {mode: 0o600, flag: 'wx'}); }
      catch (writeError) { if (writeError.code !== 'EEXIST') throw writeError; }
      key = readFileSync(keyFile);
    }
    if (key.length !== 32) throw Error('Invalid credential encryption key');
    if (process.platform !== 'win32') chmodSync(keyFile, 0o600);
    return key;
  }

  return {
    get(exchange) {
      const row = select.get(exchange);
      if (!row) return null;
      const cipher = createDecipheriv('aes-256-gcm', readKey(), row.iv);
      cipher.setAAD(Buffer.from(exchange));
      cipher.setAuthTag(row.tag);
      const payload = Buffer.concat([cipher.update(row.ciphertext), cipher.final()]);
      return {...JSON.parse(payload.toString('utf8')), updatedAt: row.updated_at};
    },
    save(exchange, credentials) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', readKey(true), iv);
      cipher.setAAD(Buffer.from(exchange));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()]);
      upsert.run(exchange, iv, cipher.getAuthTag(), ciphertext, Date.now());
    },
    close() { db.close(); },
  };
}
