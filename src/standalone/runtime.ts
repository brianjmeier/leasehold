import { DatabaseSync } from "node:sqlite"
import { mkdirSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Config } from "./config.ts"
import { emptyState, Engine, type State, type Runner } from "./engine/index.ts"
import { systemRunner } from "./runner.ts"
import { prepare } from "../drivers/index.ts"
import type { LeaseAsk, LeaseService, Launch } from "../contracts/leases.ts"

export const readState = (path: string): State => {
  if (!existsSync(path)) return emptyState()
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as State
    return {
      limits: raw.limits ?? {},
      full: raw.full,
      beatAt: raw.beatAt,
      unseen: raw.unseen,
      named: raw.named,
      leases: raw.leases ?? {},
      instances: raw.instances ?? {},
      seq: raw.seq ?? 0,
      events: raw.events ?? [],
    }
  } catch {
    throw new Error("Cannot read the saved Leasehold state. Check " + path + " before restarting.")
  }
}

export const writeState = (path: string, state: State): void => {
  const temp = `${path}.tmp`
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 })
  renameSync(temp, path)
}

export class AlreadyRunning extends Error {}

// Both transports take the same exclusive state lock. Only the standalone
// daemon binds a socket. A supervised MCP worker lives exactly as long as stdin.
export async function openPools(config: Config, runner: Runner = systemRunner()) {
  mkdirSync(config.home, { recursive: true, mode: 0o700 })
  // Acquire the OS-backed lock before reading or recovering any state.
  // An uncommitted exclusive transaction is released even after SIGKILL.
  const lock = new DatabaseSync(join(config.home, "daemon.lock"))
  try {
    lock.exec("BEGIN EXCLUSIVE")
  } catch (error) {
    lock.close()
    if ((error as { errcode?: number }).errcode === 5) throw new AlreadyRunning("leasehold is already running here")
    throw error
  }

  try {
    const statePath = join(config.home, "state.json")
    const engine = new Engine(config, readState(statePath), runner, (state) => writeState(statePath, state))
    const marked = Object.keys(engine.state.instances).length
      ? await runner.marked()
      : new Map<string, readonly number[]>()
    engine.recover(marked)
    let running: Promise<void> | undefined
    const timer = setInterval(() => {
      const beat = engine.tick().catch((error: unknown) => {
        process.stderr.write("tick: " + String(error) + "\n")
      })
      running ??= beat.finally(() => {
        running = undefined
      })
    }, config.tickMs)
    timer.unref()

    return {
      engine,
      async close() {
        clearInterval(timer)
        await running
        await engine.drain()
        lock.close()
      },
    }
  } catch (error) {
    lock.close()
    throw error
  }
}

export function localService(engine: Engine, launch?: Launch, pool?: string): LeaseService {
  const get = (id: string) => engine.verified(engine.lease(id))
  return {
    pools: async () => engine.pools(),
    ask: async (input: LeaseAsk) => {
      const ask = await prepare({ ...input, launch: launch ?? input.launch }, engine.pool(input.pool))
      return get(engine.ask(ask).id)
    },
    get,
    known: async (id) => engine.view(engine.lease(id)),
    list: async (holder) => {
      const rows = engine.list({ holder, pool })
      // A supervisor polls after the initiating call returns. Keep a failed
      // launch visible until it is acknowledged or superseded.
      if (pool && holder && !rows.length) {
        const last = engine.list({ pool, holder, all: true }).at(-1)
        if (last?.state === "failed") return [last]
      }
      return Promise.all(rows.map((row) => get(row.id)))
    },
    wait: async (id, ms) => {
      await engine.waitSettled(id, ms)
      return get(id)
    },
    using: async (id) => {
      // A host says this every few seconds. Of a ready lease it hands nothing out, and reads nothing.
      const lease = engine.lease(id)
      if (lease.state === "stopped") await engine.compareProject(lease)
      return engine.using(id)
    },
    keep: async (id, keep) => engine.keep(id, keep),
    release: async (id, why) => engine.release(id, why),
  }
}
