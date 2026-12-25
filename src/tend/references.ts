import { randomBytes } from "node:crypto"
import { projectChangedWords, type Holder, type LeaseView } from "../contracts/leases.ts"
import type { Held } from "../contracts/tend.ts"
import { clearEnv, writeEnv } from "../system/env.ts"

export type Ref = { id: string; pool: string; variant: string; envFile: string | null; keep: boolean }
const outputsOf = (connect: Held["connect"]): Record<string, string> => {
  const values = {
    URL: connect?.url,
    CDP_URL: connect?.cdpUrl,
    CDP_WS_ENDPOINT: connect?.wsEndpoint,
    DATABASE_URL: connect?.dbUrl,
    SUPABASE_URL: connect?.apiUrl,
    SUPABASE_ANON_KEY: connect?.anonKey,
    SUPABASE_SERVICE_ROLE_KEY: connect?.serviceRoleKey,
  }
  return Object.fromEntries(
    Object.entries(values).filter((pair): pair is [string, string] => typeof pair[1] === "string"),
  )
}

// IDs and env markers belong to this stdio connection. Drivers, queue
// positions and resource lifetimes belong to the worker.
export function references(holder: Holder) {
  const refs = new Map<string, Ref>()
  let closed = false
  const clear = async (ref: Ref) => {
    if (ref.envFile) await clearEnv(ref.envFile, ref.id)
  }
  const refFor = (pool: string, variant: string): Ref => {
    if (closed) throw new Error("Tend session closed")
    let ref = refs.get(pool)
    if (!ref) {
      ref = { id: "l-" + randomBytes(4).toString("hex"), pool, variant, keep: false, envFile: null }
      refs.set(pool, ref)
    }
    return ref
  }
  const view = async (ref: Ref, held: Held): Promise<LeaseView> => {
    const { id, pool } = ref
    if (closed || refs.get(pool) !== ref) throw new Error("This lease is no longer held")
    const state =
      held.kind === "building"
        ? held.waits
          ? "queued"
          : "starting"
        : held.kind === "none" || held.kind === "leaving"
          ? "released"
          : held.kind
    const outputs = state === "ready" ? outputsOf(held.connect) : null
    ref.variant = held.spec?.needs ?? held.needs ?? ref.variant
    if (state === "released" || state === "failed" || state === "stopped") await clear(ref)
    if (state === "released" && refs.get(pool) === ref) refs.delete(pool)
    if (outputs && ref.envFile && !closed) {
      const error = await writeEnv(ref.envFile, id, outputs)
      if (error) throw new Error("Tend lease is ready but the env file could not be updated: " + error)
    }
    const address = outputs?.CDP_URL ?? outputs?.DATABASE_URL ?? outputs?.URL
    const changed = held.projectChanged === true && state !== "released"
    return {
      id,
      ...(changed ? { projectChanged: true } : {}),
      pool,
      variant: ref.variant,
      holder,
      state,
      reason: held.why ?? null,
      outputs,
      port: address ? Number(new URL(address).port) : null,
      envFile: ref.envFile,
      keep: ref.keep,
      position: held.waits ? held.waits.ahead + 1 : null,
      idleLeftMs: null,
      asked: null,
      message: [
        `Tend lease ${id} (${pool}/${ref.variant}) is ${state}.${held.why ? " " + held.why : ""}`,
        ...(changed ? [projectChangedWords(id)] : []),
      ].join("\n"),
    }
  }
  return {
    refFor,
    view,
    current: (pool: string) => refs.get(pool),
    find(id: string) {
      const ref = [...refs.values()].find((one) => one.id === id)
      if (!ref || closed) throw new Error("No such lease in this MCP session.")
      return ref
    },
    async close() {
      closed = true
      await Promise.all([...refs.values()].map(clear))
      refs.clear()
    },
  }
}
