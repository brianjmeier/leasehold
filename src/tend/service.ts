import { setTimeout as delay } from "node:timers/promises"
import type { Holder, LeaseService, LeaseView } from "../contracts/leases.ts"
import { references } from "./references.ts"
import { openSession, type Session } from "./session.ts"

export async function tendClient(socket: string, holder: Holder) {
  return tendService(await openSession(socket, holder.pid), holder)
}

export function tendService(session: Session, holder: Holder): LeaseService & { close(): Promise<void> } {
  const refs = references(holder)
  const peek = session.peek
  return {
    pools: async () => session.pools,
    async list() {
      const views: LeaseView[] = []
      for (const pool of session.pools) {
        if (!session.attached && !refs.current(pool.name)) continue
        const held = await peek(pool.name)
        if (held.kind === "none" && !refs.current(pool.name)) continue
        const current = await refs.view(
          refs.refFor(pool.name, held.needs ?? held.spec?.needs ?? pool.defaultVariant),
          held,
        )
        if (current.state !== "released") views.push(current)
      }
      return views
    },
    async ask(ask) {
      const pool = session.pools.find((p) => p.name === ask.pool)
      if (!pool) throw new Error("Pool is unavailable through Tend")
      // A default request must never downgrade a Tendy's running stack or profile.
      const current = session.attached ? await peek(pool.name) : undefined
      const active = current?.needs ?? current?.spec?.needs
      const needs = ask.variant ?? active ?? refs.current(pool.name)?.variant ?? pool.defaultVariant
      if (active && needs !== active) throw new Error("Release your current Tend lease before changing its variant.")
      if (!pool.variants.includes(needs)) throw new Error("Unsupported variant: " + needs)
      const previous = refs.current(pool.name)
      if (ask.envFile && previous?.envFile && ask.envFile !== previous.envFile)
        throw new Error("Release before changing env file")
      const lease = await session.lease(pool.name, needs)
      if (lease.kind === "leaving") throw new Error("Tend is removing this lease. Ask again after cleanup.")
      const ref = refs.refFor(pool.name, needs)
      ref.envFile = ask.envFile ?? ref.envFile
      if (ask.keep !== undefined) {
        await session.keep(pool.name, ask.keep)
        ref.keep = ask.keep
      }
      return refs.view(ref, lease)
    },
    async get(id) {
      const ref = refs.find(id)
      return refs.view(ref, await peek(ref.pool))
    },
    async release(id) {
      const ref = refs.find(id)
      await session.release(ref.pool)
      return refs.view(ref, { kind: "none" })
    },
    async keep(id, kept) {
      const ref = refs.find(id)
      await session.keep(ref.pool, kept)
      ref.keep = kept
      return refs.view(ref, await peek(ref.pool))
    },
    async using(id) {
      const ref = refs.find(id)
      const current = await peek(ref.pool)
      if (current.kind === "stopped") await session.lease(ref.pool, current.needs ?? current.spec?.needs ?? ref.variant)
      else await session.using(ref.pool)
      return refs.view(ref, await peek(ref.pool))
    },
    async wait(id, ms) {
      const ref = refs.find(id)
      const deadline = Date.now() + ms
      let held = await peek(ref.pool)
      while (held.kind === "building" && !session.closed && Date.now() < deadline) {
        await delay(Math.min(500, deadline - Date.now()))
        if (session.closed || refs.current(ref.pool) !== ref) throw new Error("This lease is no longer held")
        held = await peek(ref.pool)
      }
      return refs.view(ref, held)
    },
    async close() {
      await Promise.all([session.close(), refs.close()])
    },
  }
}
