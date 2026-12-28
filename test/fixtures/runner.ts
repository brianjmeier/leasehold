// A machine the engine tests hold still: its clock, processes and ports move only when a test says so.
import type { Room } from "../../src/system/room.ts"
import type { Engine, Instance, Runner, Started } from "../../src/standalone/engine/index.ts"

export type Fake = Runner & {
  clock: number
  dead: Set<number>
  gone: Set<string>
  // Which process has an id now, where it is not the first one that had it.
  reused: Map<number, string>
  busy: Set<number>
  stopped: string[]
  kills: number[][]
  rss: Map<string, number>
  activitySeen: string | null
  marks: Map<string, number[]>
  pending: Map<string, (started: Started) => void>
  manual: boolean
  dirs: string[]
  has: Room
}

export const fake = (): Fake => {
  let pgid = 1000
  const runner: Fake = {
    clock: Date.UTC(2030, 0, 1),
    dead: new Set(),
    gone: new Set(),
    reused: new Map(),
    busy: new Set(),
    stopped: [],
    kills: [],
    rss: new Map(),
    activitySeen: null,
    marks: new Map(),
    pending: new Map(),
    manual: false,
    dirs: [],
    has: { load: 0, cores: 8, memoryFreeMb: 32_000 },
    room: () => runner.has,
    now: () => runner.clock,
    bootId: () => "boot-1",
    holderAlive: (pid) => !runner.dead.has(pid),
    processes: async (pids) =>
      new Map(pids.filter((pid) => !runner.dead.has(pid)).map((pid) => [pid, runner.reused.get(pid) ?? "first"])),
    portFree: async (port) => !runner.busy.has(port),
    holdPort: async () => async () => undefined,
    portHolder: async () => null,
    freePort: async () => 40_000,
    start: (instance: Instance) => {
      pgid += 1
      const mine = pgid
      if (runner.manual) return new Promise((resolve) => runner.pending.set(instance.id, resolve))
      return Promise.resolve({ kind: "started", pgid: mine, boot: "boot-1" })
    },
    stop: async (instance) => {
      runner.stopped.push(instance.id)
    },
    alive: (instance) => !runner.gone.has(instance.id),
    activity: async () => runner.activitySeen,
    memoryMb: async (instance) => runner.rss.get(instance.id) ?? null,
    marked: async () => runner.marks,
    killGroups: (pgids) => {
      runner.kills.push([...pgids])
    },
    shell: async () => ({ ok: true, out: "" }),
    writeEnv: async () => null,
    clearEnv: async () => undefined,
    removeDir: async (path) => {
      runner.dirs.push(path)
    },
    resolve: async (name) => (name === "chrome" ? "/bin/chrome" : null),
  }
  return runner
}

export const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

// Time as a machine that is awake lives it: a beat every minute.
export const pass = async (engine: Engine, runner: Fake, span: number): Promise<void> => {
  for (let left = span; left > 0; left -= 60_000) {
    runner.clock += Math.min(left, 60_000)
    await engine.tick()
  }
}
