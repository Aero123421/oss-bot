import Database from "better-sqlite3";
import {
  chmodSync, closeSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdtempSync,
  openSync, realpathSync, rmSync, statSync,
} from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const USAGE = "Usage: npm run workspace:backup -- --source PATH --output PATH";
const SIDECARS = ["-wal", "-shm", "-journal"];

class BackupError extends Error {}

function checkWorkspace(db: Database.Database) {
  const tables = db.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('meta','bots','threads','messages')",
  ).all();
  if (tables.length !== 4 ||
      typeof db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").pluck().get() !== "string") {
    throw new BackupError("Source is not an initialized OSSbot workspace.");
  }
}

function checkAvailable(output: string) {
  for (const filename of [output, ...SIDECARS.map((ext) => output + ext)]) {
    try {
      lstatSync(filename);
      throw new BackupError("Output or a SQLite sidecar already exists. Choose a fresh destination.");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
  }
}

async function snapshot(sourceValue: string, outputValue: string) {
  const source = realpathSync(path.resolve(sourceValue));
  if (!statSync(source).isFile()) throw new BackupError("Source must be an existing SQLite file.");
  const requested = path.resolve(outputValue);
  const outputDir = realpathSync(path.dirname(requested));
  const output = path.join(outputDir, path.basename(requested));
  if (source === output || SIDECARS.some((ext) => output === source + ext)) {
    throw new BackupError("Output must be separate from the workspace and its SQLite sidecars.");
  }
  checkAvailable(output);
  const src = new Database(source, { readonly: true, fileMustExist: true, timeout: 1000 });
  let stage: string | undefined;
  let published = false;
  try {
    src.pragma("trusted_schema = OFF");
    checkWorkspace(src);
    // Keep all temporary state private and on the destination filesystem.
    stage = mkdtempSync(path.join(outputDir, ".ossbot-backup-"));
    if (process.platform !== "win32") chmodSync(stage, 0o700);
    const candidate = path.join(stage, "snapshot.sqlite");
    const file = openSync(candidate, "wx", 0o600);
    try {
      if (process.platform !== "win32") fchmodSync(file, 0o600);
    } finally {
      closeSync(file);
    }
    const deadline = performance.now() + 60_000;
    await src.backup(candidate, { progress: () => {
      if (performance.now() > deadline) {
        throw new BackupError("Snapshot timed out. Try again when workspace writes are quieter.");
      }
      return 100;
    } });

    // Publish one self-contained database file, never a main file that requires its WAL.
    const copy = new Database(candidate, { fileMustExist: true });
    try {
      copy.pragma("trusted_schema = OFF");
      if (copy.pragma("journal_mode = DELETE", { simple: true }) !== "delete") {
        throw new BackupError("Could not finalize a standalone SQLite snapshot.");
      }
      const checks = copy.pragma("integrity_check") as { integrity_check: string }[];
      if (checks.length !== 1 || checks[0]?.integrity_check !== "ok") {
        throw new BackupError("Snapshot failed SQLite integrity verification.");
      }
      checkWorkspace(copy);
    } finally {
      copy.close();
    }
    const staged = openSync(candidate, "r");
    try {
      if (process.platform !== "win32" && (fstatSync(staged).mode & 0o777) !== 0o600) {
        throw new BackupError("Snapshot permissions are not private (0600).");
      }
      fsyncSync(staged);
    } finally {
      closeSync(staged);
    }
    checkAvailable(output);
    // Hard link is an atomic no-replace publish, including concurrent CLI invocations.
    try {
      linkSync(candidate, output);
      published = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new BackupError("Output already exists. Choose a fresh destination.");
      }
      throw err;
    }
    if (process.platform !== "win32") {
      try {
        const directory = openSync(outputDir, "r");
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      } catch {
        console.warn("Snapshot was published, but the destination directory could not be synced. Power-loss durability is unconfirmed.");
      }
    }
  } finally {
    try {
      src.close();
    } finally {
      if (stage) {
        try {
          rmSync(stage, { recursive: true, force: true });
        } catch (err) {
          if (!published) throw err;
          console.warn("Snapshot is valid, but private staging cleanup failed in the destination directory.");
        }
      }
    }
  }
}

async function main() {
  let options;
  try {
    options = parseArgs({
      options: { source: { type: "string" }, output: { type: "string" }, help: { type: "boolean", short: "h" } },
      allowPositionals: false,
    }).values;
  } catch {
    throw new BackupError(USAGE);
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (!options.source?.trim() || !options.output?.trim()) throw new BackupError(USAGE);
  await snapshot(options.source, options.output);
  console.log("SQLite workspace snapshot saved and verified.");
}

main().catch((err: unknown) => {
  // Don't print a SQLite error, paths, or any workspace data.
  console.error(err instanceof BackupError ? err.message :
    "Workspace backup failed. Check that the source is a readable SQLite file and the destination supports local hard links.");
  process.exitCode = 1;
});
