import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"

export type MemoryMachine = {
  readonly platform: string
  now(): number
  read(path: string): Promise<string>
  run(program: string, args: readonly string[]): Promise<string>
}

// A look costs macOS over half a second of processor time for one browser, and longer on a busy
// machine, which is when the cap matters. One that fails is made again at the next beat.
const FOOTPRINT_EVERY_MS = 30_000

const kbOf = (text: string, field: string): number | null => {
  const found = new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(text)?.[1]
  return found === undefined ? null : Number(found)
}

// Pages of its own, in memory and swapped out.
const wroteKb = (status: string): number | null => {
  const inMemory = kbOf(status, "RssAnon")
  return inMemory === null ? null : inMemory + (kbOf(status, "VmSwap") ?? 0)
}

// What processes really take from the machine, in MB. Resident size counts the pages they share
// once for each of them, which for a browser is several times what it takes.
export function memoryOn(machine: MemoryMachine) {
  const textOf = (path: string) => machine.read(path).catch(() => "")

  // Linux splits a shared page between those who share it. It hides that from us for a process
  // that asked not to be inspected. That one counts with the pages it wrote, less all its parent
  // wrote, some of which it shares: too little rather than too much.
  const linuxKb = async (pid: number): Promise<number | null> => {
    const shares = await textOf(`/proc/${pid}/smaps_rollup`)
    const kb = kbOf(shares, "Pss")
    if (kb !== null) return kb + (kbOf(shares, "SwapPss") ?? 0)
    const status = await textOf(`/proc/${pid}/status`)
    const wrote = wroteKb(status)
    const parents = wroteKb(await textOf(`/proc/${kbOf(status, "PPid")}/status`))
    return wrote === null || parents === null ? null : Math.max(0, wrote - parents)
  }

  // Leaves out each process whose memory cannot be read.
  async function processMb(pids: readonly number[]): Promise<ReadonlyMap<number, number>> {
    if (pids.length === 0) return new Map()
    if (machine.platform === "darwin") {
      const said = await machine.run("/usr/bin/footprint", ["-f", "bytes", ...pids.map(String)])
      const found = said.matchAll(/ \[(\d+)\]: .*\bFootprint: (\d+) B/g)
      return new Map([...found].map(([, pid, bytes]) => [Number(pid), Number(bytes) / 1024 / 1024]))
    }
    const read = await Promise.all(pids.map(async (pid) => [pid, await linuxKb(pid)] as const))
    return new Map(read.flatMap(([pid, kb]) => (kb === null ? [] : [[pid, kb / 1024] as const])))
  }

  const looks = new Map<number, { readonly at: number; readonly mb: number }>()

  // Null when no process of the group can be read.
  async function groupMb(pgid: number): Promise<number | null> {
    const at = machine.now()
    // One from ahead of the clock was made before it was set back.
    for (const [group, look] of looks) if (at - look.at >= FOOTPRINT_EVERY_MS || at < look.at) looks.delete(group)
    const recent = looks.get(pgid)
    if (recent !== undefined) return recent.mb
    const rows = (await machine.run("ps", ["-axo", "pid=,pgid="])).split("\n").map((row) => row.trim().split(/\s+/))
    const each = await processMb(rows.filter((row) => Number(row[1]) === pgid).map((row) => Number(row[0])))
    const mb = each.size === 0 ? null : [...each.values()].reduce((sum, one) => sum + one, 0)
    if (machine.platform === "darwin" && mb !== null) looks.set(pgid, { at, mb })
    return mb
  }

  return { processMb, groupMb }
}

export const systemMemory = memoryOn({
  platform: process.platform,
  now: () => Date.now(),
  read: (path) => readFile(path, "utf8"),
  run: (program, args) =>
    new Promise((resolve) =>
      execFile(program, args, { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (_, stdout) => resolve(stdout)),
    ),
})
