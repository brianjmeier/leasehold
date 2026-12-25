// How the hook of a client reaches the bridge that holds its session with a host. The bridge keeps
// a file that names the holder, and the hook touches it before a command. Where no bridge speaks
// for a holder there is no file, and nothing happens.
import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const folderOf = (home: string) => join(home, "at-work")
const nameOf = (holder: string) => createHash("sha256").update(holder).digest("hex").slice(0, 32) + "."

export function listenAtWork(home: string, holder: string) {
  const file = join(folderOf(home), nameOf(holder) + process.pid)
  try {
    mkdirSync(folderOf(home), { recursive: true, mode: 0o700 })
    writeFileSync(file, "", { mode: 0o600 })
  } catch (error) {
    process.stderr.write("leasehold: hooks cannot say that this client is at work: " + (error as Error).message + "\n")
  }
  return {
    // When the holder was last at work.
    last: (): number => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0,
    close: () => rmSync(file, { force: true }),
  }
}
export type AtWork = ReturnType<typeof listenAtWork>

export function hearAtWork(home: string, holder: string, at = Date.now()): void {
  try {
    const files = readdirSync(folderOf(home)).filter((name) => name.startsWith(nameOf(holder)))
    for (const name of files) utimesSync(join(folderOf(home), name), at / 1000, at / 1000)
  } catch {
    // No bridge listens, or it just closed.
  }
}
