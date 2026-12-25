import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"

export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

const outputOf = (program: string, args: readonly string[]): Promise<string> =>
  new Promise((resolve) => {
    // The same instant has to read the same wherever the machine travels.
    const env = { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" }
    execFile(program, args, { timeout: 10_000, env }, (_, stdout) => resolve(stdout))
  })

// Linux counts a start from the boot, which has an id. ps works it out from the clock there, which can shift.
const linuxProcess = async (pid: number, boot: string): Promise<string | null> => {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "")
  const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]
  return started ? boot + ":" + started : null
}

export async function processes(pids: readonly number[]): Promise<ReadonlyMap<number, string>> {
  if (pids.length === 0) return new Map()
  if (process.platform === "linux") {
    const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8").catch(() => "")).trim()
    if (boot === "") return new Map()
    const found = await Promise.all(pids.map(async (pid) => [pid, await linuxProcess(pid, boot)] as const))
    return new Map(found.flatMap(([pid, one]) => (one === null ? [] : [[pid, one] as const])))
  }
  const rows = await outputOf("ps", ["-o", "pid=,lstart=", "-p", pids.join(",")])
  return new Map([...rows.matchAll(/^\s*(\d+)\s+(\S.*?)\s*$/gm)].map(([, pid, started]) => [Number(pid), started!]))
}
