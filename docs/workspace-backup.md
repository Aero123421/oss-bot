# Local SQLite workspace snapshot

From the source checkout with root dependencies installed, use Node.js 22+:

```bash
npm run build
npm run --silent workspace:backup -- --source ./data/oss-bot.sqlite --output /private/backup/workspace.sqlite
```

Specify the actual configured `DATABASE_PATH` as the source. The output directory
must already exist, be private and trusted, and support hard links. Neither the
destination nor its SQLite sidecar names may already exist. The command opens
the original database read-only and uses [SQLite Online Backup](https://www.sqlite.org/backup.html)
to make an internally consistent snapshot, including committed data from WAL.
Concurrent writes can make the backup restart; it does not promise an exact
call-start timestamp. It checks the snapshot before publishing a single file
without replacing an existing backup. It flushes the staged file before
publication and attempts to sync the destination directory on POSIX. A directory
sync warning means the verified output exists, but its survival across power
loss is unconfirmed. An unusually busy database can time out;
retry with quieter writes. Do not substitute copying only the live main file.

The snapshot contains persisted chats and workspace settings, including stored
job receipts and schedule records where present. It copies the full database,
including any sensitive values already stored there (for example, bot
environment settings). It is not encrypted; keep it private. On POSIX the file
is mode 0600; on Windows, restrict access via the destination directory and do
not assume a power-loss guarantee. It does not include `.env`, credentials
kept outside SQLite, external files or artifacts, or running processes. This
command runs where the SQLite file is accessible; a Compose volume path inside
a container is not automatically available to a command on the host.

## Rehearse recovery without touching the live workspace

Keep the verified snapshot as a reference. Copy it to a **new, separate path**
in a private test directory and point a matching build at that copy with
`DATABASE_PATH`, a different local port and `OSS_BOT_HOST=127.0.0.1`. Do not
reuse the production `.env`; use a temporary synthetic token and local runtime
without provider credentials. If your build supports snapshot schedules, set
`OSS_BOT_SNAPSHOT_SCHEDULE=0` so restored schedules cannot start work. Use a separate
Web instance configured for the test API if you need the UI. Verify health and
read back expected rooms and their history; avoid sending messages to providers
or starting jobs against real data. When booting a copy the app can update its
database, so never start the API directly against your saved snapshot.

There is no automated live restore. Stopping/switching an actual installation
and backing up data outside SQLite are separate operator steps. If the process
is forcibly killed, inspect the private output directory for an abandoned
`.ossbot-backup-*` staging directory before discarding it; do not delete a
directory belonging to an active backup.
