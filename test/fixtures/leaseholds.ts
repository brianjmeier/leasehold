import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { parseConfig } from "../../src/standalone/config.ts"
import { emptyState, Engine, type State } from "../../src/standalone/engine/index.ts"
import type { Ports } from "../../src/system/ports.ts"
import { fake } from "./runner.ts"
import { machine, portsOf } from "./supabase-machine.ts"

export const LONGEST_BEAT = 3_600_000

// One Leasehold per home, on the ports and containers of one machine.
export function leaseholds(t: TestContext, ports: Ports = portsOf()) {
  const host = machine(t)
  const open = (home: string, state: State = emptyState()) => {
    const path = join(host.root, home)
    mkdirSync(path, { recursive: true })
    // Beats this far apart are ordinary ones, so that hours pass in a few of them.
    const config = parseConfig({ builtins: true, sweepEveryMs: 3_600_000, tickMs: LONGEST_BEAT / 3 }, path)
    const runner = { ...fake(), ...ports }
    runner.now = () => runner.clock
    runner.removeDir = (folder) => rm(folder, { recursive: true, force: true })
    const engine = new Engine(config, state, runner, () => undefined)
    const ask = async (holder: string) => {
      const { launch } = await host.stackOf(holder, host.checkoutOf(home + "-" + holder), undefined)
      return engine.ask({ pool: "supabase", variant: "db", holder: { id: holder, pid: null, label: null }, launch }).id
    }
    const portOf = (id: string) => {
      const { state, port, reason } = engine.view(engine.lease(id))
      assert.equal(state, "ready", String(reason))
      return port
    }
    const holding = () => engine.pools().find((one) => one.name === "supabase")!.running
    const beat = async (after = 60_000) => {
      runner.clock += after
      await engine.tick()
      await engine.drain()
    }
    const pass = async (span: number) => {
      for (let left = span; left > 0; left -= LONGEST_BEAT) await beat(Math.min(left, LONGEST_BEAT))
    }
    return { engine, runner, ask, portOf, holding, beat, pass }
  }
  return { ...host, open }
}
