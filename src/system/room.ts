import { availableParallelism, loadavg } from "node:os"
import { readFileSync } from "node:fs"

// How busy the machine is now. Null for what this system does not say truthfully.
export type Room = { readonly load: number; readonly cores: number; readonly memoryFreeMb: number | null }

// What a program could still be given. A Mac counts what it would free at once as used, so it is not asked.
export const availableMb = (meminfo: string): number | null => {
  const kb = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1]
  return kb === undefined ? null : Math.floor(Number(kb) / 1024)
}

const meminfo = (): string => {
  try {
    return readFileSync("/proc/meminfo", "utf8")
  } catch {
    return ""
  }
}

export const systemRoom = (): Room => ({
  load: loadavg()[0]!,
  cores: availableParallelism(),
  memoryFreeMb: availableMb(meminfo()),
})
