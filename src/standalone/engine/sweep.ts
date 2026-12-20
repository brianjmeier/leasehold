import { sighted } from "../../core/policy.ts"
import { fill, type Config } from "../config.ts"
import { instancePrefix, RUNNING, type Runner, type State } from "./model.ts"

export function orphanSweep(config: Config, state: State, runner: Runner) {
  let unknownSince: Readonly<Record<string, number>> = {}
  // Kills what carries a leasehold mark but belongs to no instance this daemon knows of.
  return async function sweep(): Promise<readonly string[]> {
    const now = runner.now()
    const marked = await runner.marked()
    const removals = new Map<string, string>()
    const groups = new Map<string, readonly number[]>()
    for (const pool of Object.values(config.pools)) {
      const prefix = instancePrefix(config.home, pool.name) + "-"
      const ours = (id: string) => id.startsWith(prefix) && /^[0-9a-f]{8}$/.test(id.slice(prefix.length))
      for (const [id, pgids] of marked) if (ours(id)) groups.set(id, pgids)
      if (pool.sweep === null) continue
      const listed = await runner.shell(pool.sweep.list)
      if (!listed.ok) continue
      for (const id of listed.out.split(/\s+/).filter(ours)) {
        removals.set(id, fill(pool.sweep.remove, { instance: id, pool: pool.name }))
      }
    }
    // Take the ownership snapshot after the potentially slow process and container probes.
    const known = new Set(
      Object.values(state.instances)
        .filter((one) => RUNNING.includes(one.state) || one.pgid !== null)
        .map((one) => one.id),
    )
    const seen = sighted([...groups.keys(), ...removals.keys()], known, unknownSince, now, config.sweepGraceMs)
    unknownSince = seen.unnamed
    const swept: string[] = []
    for (const id of seen.due) {
      const pgids = groups.get(id)
      if (pgids) runner.killGroups(pgids)
      const command = removals.get(id)
      if (command && !(await runner.shell(command)).ok) continue
      swept.push(id)
    }
    return swept
  }
}
