// Transport adapter only. Tend owns the queue, drivers, credentials and lifecycle.
import { randomBytes } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

import { once, type Client } from "./client.ts"
import type { Holder, LeaseAsk, LeaseView } from "./engine.ts"
import { systemRunner } from "./runner.ts"

const credential = (socket: string) => join(dirname(socket), "credentials", "leasehold")
export const tendSocket = (explicit: boolean): string | null => {
  if (process.env.LEASEHOLD_TEND_SOCKET) return process.env.LEASEHOLD_TEND_SOCKET
  const socket = join(
    homedir(),
    process.platform === "darwin" ? "Library/Application Support" : ".local/share",
    "dev.tend",
    "daemon.sock",
  )
  if (explicit || process.env.TEND_TENDY_TOKEN) return socket
  if (process.env.LEASEHOLD_SOCKET || process.env.LEASEHOLD_HOME || process.env.LEASEHOLD_CONFIG) return null
  return existsSync(credential(socket)) || existsSync(socket) ? socket : null
}

type Pool = { name: string; variants: string[] }
type Open = { pools: Pool[]; attached: boolean; ticket?: string }
type Held = {
  kind: "building" | "ready" | "failed" | "leaving" | "none" | "stopped"
  needs?: string
  spec?: { needs: string }
  why?: string
  waits?: { ahead: number } | null
  connect?: {
    cdpUrl?: string
    wsEndpoint?: string
    dbUrl?: string
    apiUrl?: string
    anonKey?: string
    serviceRoleKey?: string
  }
}
type Ref = { id: string; pool: string; variant: string; envFile: string | null; keep: boolean }
const outputsOf = (connect: Held["connect"]): Record<string, string> => {
  const values = {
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

export async function tendClient(socket: string, holder: Holder): Promise<Client & { close(): Promise<void> }> {
  const native = process.env.TEND_TENDY_TOKEN
  const bootstrap = () => {
    try {
      return readFileSync(credential(socket), "utf8").trim()
    } catch {
      throw new Error(
        "Start a Tend build with Leasehold support or set LEASEHOLD_TEND_SOCKET. No other daemon was started.",
      )
    }
  }
  let token = native || bootstrap()
  const rpc = <T>(action: string, extra: object = {}) =>
    once<T>(socket, "POST", "/v1/leasehold", { action, ...extra }, 60000, token)
  const opened = await rpc<Open>("open", { workspace: realpathSync(process.env.LEASEHOLD_WORKSPACE || process.cwd()) })
  if (opened.pools.length === 0) throw new Error("No browser or Supabase tools are available to this Tend session.")
  if (!opened.attached && !opened.ticket) throw new Error("Tend did not issue a session")
  if (opened.ticket) token = opened.ticket
  const refs = new Map<string, Ref>()
  const runner = systemRunner()
  let closed = false
  const heartbeat = opened.attached
    ? null
    : setInterval(() => {
        if (holder.pid !== null && !runner.holderAlive(holder.pid)) {
          process.stdin.destroy()
          return
        }
        void rpc("heartbeat").catch((error: Error) => process.stderr.write("leasehold: " + error.message + "\n"))
      }, 10000)
  heartbeat?.unref()
  const clear = async (ref: Ref) => {
    if (ref.envFile) await runner.clearEnv(ref.envFile, ref.id)
  }
  const refFor = (pool: string, variant: string): Ref => {
    let ref = refs.get(pool)
    if (!ref) {
      ref = { id: "l-" + randomBytes(4).toString("hex"), pool, variant, keep: false, envFile: null }
      refs.set(pool, ref)
    }
    return ref
  }
  const view = async (ref: Ref, held: Held): Promise<LeaseView> => {
    const { id, pool } = ref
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
      const error = await runner.writeEnv(ref.envFile, id, outputs)
      if (error) throw new Error("Tend lease is ready but the env file could not be updated: " + error)
    }
    const address = outputs?.CDP_URL ?? outputs?.DATABASE_URL
    return {
      id,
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
      message: `Tend lease ${id} (${pool}/${ref.variant}) is ${state}.${held.why ? " " + held.why : ""}`,
    }
  }
  const peek = async (pool: string) => (await rpc<{ lease: Held }>("held", { pool })).lease
  async function dispatch(method: string, path: string, body: unknown): Promise<unknown> {
    if (closed) throw new Error("Tend session closed")
    const url = new URL(path, "http://local")
    if (method === "GET" && url.pathname === "/pools") return opened.pools
    if (method === "GET" && url.pathname === "/leases") {
      const views: LeaseView[] = []
      for (const pool of opened.pools) {
        if (!opened.attached && !refs.has(pool.name)) continue
        const held = await peek(pool.name)
        if (held.kind === "none" && !refs.has(pool.name)) continue
        const current = await view(refFor(pool.name, held.needs ?? held.spec?.needs ?? pool.variants[0]!), held)
        if (current.state !== "released") views.push(current)
      }
      return views
    }
    if (method === "POST" && url.pathname === "/leases") {
      const ask = body as LeaseAsk
      const pool = opened.pools.find((p) => p.name === ask.pool)
      if (!pool) throw new Error("Pool is unavailable through Tend")
      // A default request must never downgrade a Tendy's running stack or profile.
      const current = opened.attached ? await peek(pool.name) : undefined
      const active = current?.needs ?? current?.spec?.needs
      const needs = ask.variant ?? active ?? refs.get(pool.name)?.variant ?? pool.variants[0]!
      if (active && needs !== active) throw new Error("Release your current Tend lease before changing its variant.")
      if (!pool.variants.includes(needs)) throw new Error("Unsupported variant: " + needs)
      const previous = refs.get(pool.name)
      if (ask.envFile && previous?.envFile && ask.envFile !== previous.envFile)
        throw new Error("Release before changing env file")
      const { lease } = await rpc<{ lease: Held }>("lease", { pool: pool.name, needs })
      if (lease.kind === "leaving") throw new Error("Tend is removing this lease. Ask again after cleanup.")
      const ref = refFor(pool.name, needs)
      ref.envFile = ask.envFile ?? ref.envFile
      if (ask.keep !== undefined) {
        await rpc("keep", { pool: pool.name, kept: ask.keep })
        ref.keep = ask.keep
      }
      return view(ref, lease)
    }
    const [, , id, action] = url.pathname.split("/")
    const ref = [...refs.values()].find((one) => one.id === id)
    if (!ref) throw new Error("No such lease in this MCP session.")
    const pool = ref.pool
    if (method === "POST" && action === "release") {
      await rpc("release", { pool })
      return view(ref, { kind: "none" })
    }
    if (method === "POST" && action === "keep") {
      const kept = (body as { keep: boolean }).keep
      await rpc("keep", { pool, kept })
      ref.keep = kept
    }
    if (method === "POST" && action === "using") {
      const current = await peek(pool)
      if (current.kind === "stopped")
        await rpc("lease", { pool, needs: current.needs ?? current.spec?.needs ?? ref.variant })
      else await rpc("using", { pool })
    }
    const deadline = Date.now() + Math.min(600000, Number(url.searchParams.get("timeoutMs")) || 0)
    let held = await peek(pool)
    while (action === "wait" && held.kind === "building" && !closed && Date.now() < deadline) {
      await delay(Math.min(500, deadline - Date.now()))
      held = await peek(pool)
    }
    return view(ref, held)
  }
  return {
    socket,
    call: <T>(method: string, path: string, body?: unknown) => dispatch(method, path, body) as Promise<T>,
    async close() {
      if (closed) return
      closed = true
      if (heartbeat) clearInterval(heartbeat)
      if (!opened.attached) await rpc("close").catch(() => undefined)
      await Promise.all([...refs.values()].map(clear))
    },
  }
}
