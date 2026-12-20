import { mkdirSync, chmodSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { Managed } from "../core/managed.ts"

export type Row = Managed & Record<string, unknown>
export type Pool = { records: Record<string, Row>; revision: number }
export const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x)

export function recordsOf(value: unknown): Pool["records"] {
  if (!object(value)) throw new Error("Expected pool records")
  for (const [owner, row] of Object.entries(value)) {
    if (
      !owner ||
      !object(row) ||
      !object(row.state) ||
      !["asked", "ready", "failed", "stopped", "leaving"].includes(String(row.state.kind)) ||
      (row.block !== null && (!Number.isSafeInteger(row.block) || Number(row.block) < 0))
    )
      throw new Error("Incompatible driver record")
  }
  return value as Pool["records"]
}

// The host drives resource-specific effects outside transactions. A stale
// completion must never overwrite another admission or a concurrent release.
export function storage(home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const file = join(home, "pools.sqlite")
  const db = new DatabaseSync(file)
  try {
    chmodSync(file, 0o600)
    db.exec(
      "PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS pools (name TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL); COMMIT;",
    )
    const load = db.prepare("SELECT revision,body FROM pools WHERE name=?")
    const save = db.prepare("UPDATE pools SET revision=revision+1,body=? WHERE name=? AND revision=?")
    const create = db.prepare("INSERT OR IGNORE INTO pools VALUES(?,0,?)")
    return {
      open(pool: string, seed: unknown) {
        if (!load.get(pool)) create.run(pool, JSON.stringify(recordsOf(seed)))
      },
      read(pool: string): Pool {
        const row = load.get(pool)
        if (!row) throw new Error("Initialize this pool before using it")
        return { revision: Number(row.revision), records: recordsOf(JSON.parse(String(row.body))) }
      },
      write(pool: string, revision: number, records: Pool["records"]) {
        if (save.run(JSON.stringify(records), pool, revision).changes !== 1) throw new Error("Stale driver write")
      },
      close() {
        db.close()
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
