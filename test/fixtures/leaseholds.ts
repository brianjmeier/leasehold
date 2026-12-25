import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { parseConfig } from "../../src/standalone/config.ts"
import { emptyState, Engine, type State } from "../../src/standalone/engine/index.ts"
import { localService } from "../../src/standalone/runtime.ts"
import type { Ports } from "../../src/system/ports.ts"
import { fake } from "./runner.ts"
import { machine, portsOf } from "./supabase-machine.ts"

export const LONGEST_BEAT = 3_600_000

// One Leasehold per home, on the ports and containers of one machine.
export function leaseholds(t: TestContext, ports: Ports = portsOf()) {
  const host = machine(t)
  const open = (home: string, state: State = emptyState(), supabase: Record<string, unknown> = {}) => {
    const path = join(host.root, home)
    mkdirSync(path, { recursive: true })
    // Beats this far apart are ordinary ones, so that hours pass in a few of them.
    const config = parseConfig({ sweepEveryMs: 3_600_000, tickMs: LONGEST_BEAT / 3, pools: { supabase } }, path)
    const runner = { ...fake(), ...ports }
    runner.now = () => runner.clock
    runner.removeDir = (folder) => rm(folder, { recursive: true, force: true })
    const engine = new Engine(config, state, runner, () => undefined)
    const launches: Record<string, ReturnType<typeof host.stackOf>> = {}
    // What a holder asks with, from the same checkout each time.
    const launch = async (holder: string) => {
      const checkout = (launches[holder] ??= host.stackOf(holder, host.checkoutOf(home + "-" + holder), undefined))
      const { launch } = await checkout
      return { pool: "supabase", variant: "db", holder: { id: holder, pid: null, label: null }, launch }
    }
    // Asks as a client does: its project is read again each time.
    const service = localService(engine)
    const lease = async (holder: string) => {
      const { launch: before } = await launch(holder)
      const asks = { pool: "supabase", variant: "db", holder: { id: holder, pid: null, label: null } }
      return service.ask({ ...asks, launch: { workspace: before.workspace } })
    }
    const ask = async (holder: string) => engine.ask(await launch(holder)).id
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
    return { engine, runner, launch, lease, ask, portOf, holding, beat, pass }
  }
  return { ...host, open }
}
