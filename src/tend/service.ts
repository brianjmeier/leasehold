import { setTimeout as delay } from "node:timers/promises"
import type { Holder, LeaseService, LeaseView } from "../contracts/leases.ts"
import { listenAtWork } from "../system/at-work.ts"
import { references } from "./references.ts"
import { openSession, type Session } from "./session.ts"
export { hearAtWork } from "../system/at-work.ts"

const LISTEN_MS = 10_000
const SAID_AGAIN_MS = 60_000

export async function tendClient(socket: string, holder: Holder, home: string) {
  const service = tendService(await openSession(socket, holder.pid), holder, home)
  const timer = setInterval(() => {
    void service
      .listen()
      .catch((error: Error) => process.stderr.write("leasehold: " + error.message + "\n"))
  }, LISTEN_MS)
  timer.unref()
  return service
}

export function tendService(
  session: Session,
  holder: Holder,
  home: string,
): LeaseService & { listen(): Promise<void>; close(): Promise<void> } {
  const refs = references(holder)
  const peek = session.peek
  // Exactly one side speaks for a holder. Tend knows when a Tendy of its own is at work, and nothing
  // of a guest, whose session only this bridge can use.
  const work = session.attached ? null : listenAtWork(home, holder.id)
  let told = work?.last() ?? 0
  return {
    // Tells Tend that its guest is at work, once its hook said so. It starts no stopped lease again.
    async listen() {
      const last = work?.last() ?? 0
      if (last - told < SAID_AGAIN_MS) return
      for (const { name } of session.pools)
        if (refs.current(name) && (await peek(name)).kind === "ready") await session.using(name)
      told = last
    },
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
      work?.close()
      await Promise.all([session.close(), refs.close()])
    },
  }
}
