import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import Database from "better-sqlite3";

const cli = fileURLToPath(new URL("../src/cli/workspaceBackup.ts", import.meta.url));
const EXPECTED_TEXT = "Local fictional conversation";
const windows = process.platform === "win32";

async function backup(source: string, output: string) {
  const child = spawn(process.execPath, ["--import", "tsx", cli, "--source", source, "--output", output], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { err += chunk; });
  const [code, signal] = await once(child, "close");
  assert.equal(signal, null);
  for (const sensitive of [source, output, EXPECTED_TEXT]) {
    assert.ok(!out.includes(sensitive) && !err.includes(sensitive));
  }
  return { code, out, err };
}

function withWorkspace(dir: string) {
  const source = path.join(dir, "live space.sqlite");
  const db = new Database(source);
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO meta VALUES ('schema_version', '2');
    CREATE TABLE bots (id TEXT PRIMARY KEY);
    CREATE TABLE threads (id TEXT PRIMARY KEY);
    CREATE TABLE messages (content TEXT);
  `);
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.prepare("INSERT INTO messages VALUES (?)").run(EXPECTED_TEXT);
  assert.ok(statSync(source + "-wal").size > 0);
  return { source, db };
}

test("verified workspace backup includes committed WAL data while the writer stays open", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ossbot-test-backup-"));
  const { source, db } = withWorkspace(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const output = path.join(dir, "workspace snapshot.sqlite");
  const result = await backup(source, output);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /saved and verified/);
  if (!windows) assert.equal(statSync(output).mode & 0o777, 0o600);

  const snapshot = new Database(output, { readonly: true, fileMustExist: true });
  try {
    assert.equal(snapshot.pragma("journal_mode", { simple: true }), "delete");
    assert.equal(snapshot.prepare("SELECT content FROM messages").pluck().get(), EXPECTED_TEXT);
    assert.equal(db.prepare("SELECT COUNT(*) FROM messages").pluck().get(), 1);
    assert.ok(db.open);
  } finally {
    snapshot.close();
  }
  assert.ok(!existsSync(output + "-wal"));
  assert.ok(!existsSync(output + "-shm"));
  assert.ok(!readdirSync(dir).some((entry) => entry.startsWith(".ossbot-backup-")));
});

test("workspace backup never overwrites an existing destination or allows two winners", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ossbot-test-backup-"));
  const { source, db } = withWorkspace(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const existing = path.join(dir, "existing.sqlite");
  writeFileSync(existing, "fictional existing file");
  assert.equal((await backup(source, existing)).code, 1);
  assert.equal(readFileSync(existing, "utf8"), "fictional existing file");
  const output = path.join(dir, "shared.sqlite");
  const contenders = await Promise.all([backup(source, output), backup(source, output)]);
  assert.deepEqual(contenders.map(({ code }) => code).sort(), [0, 1]);
  const snapshot = new Database(output, { readonly: true, fileMustExist: true });
  try {
    assert.equal(snapshot.prepare("SELECT content FROM messages").pluck().get(), EXPECTED_TEXT);
  } finally {
    snapshot.close();
  }
  assert.ok(!readdirSync(dir).some((entry) => entry.startsWith(".ossbot-backup-")));
});

test("workspace backup refuses a missing or unrelated database and an occupied sidecar", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ossbot-test-backup-"));
  const { source, db } = withWorkspace(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const other = path.join(dir, "other.sqlite");
  const unrelated = new Database(other);
  unrelated.exec("CREATE TABLE saved (id INTEGER)");
  unrelated.close();

  const output = path.join(dir, "output.sqlite");
  const missing = path.join(dir, "missing.sqlite");
  assert.equal((await backup(missing, output)).code, 1);
  assert.equal((await backup(other, output)).code, 1);
  assert.ok(!existsSync(missing));
  writeFileSync(output + "-wal", "fictional sidecar");
  assert.equal((await backup(source, output)).code, 1);
  assert.equal(readFileSync(output + "-wal", "utf8"), "fictional sidecar");
  assert.ok(!existsSync(output));
  assert.ok(!readdirSync(dir).some((entry) => entry.startsWith(".ossbot-backup-")));
});
