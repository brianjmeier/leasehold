// One daemon per machine owns the pools. Agents reach it through the MCP server, the CLI,
// or this HTTP API on a unix socket.
import { DatabaseSync } from "node:sqlite"
import {
  chmodSync,
  lstatSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { join } from "node:path"

import { loadConfig, socketPath, type Config } from "./config.ts"
import { emptyState, Engine, guardCommand, LeaseError, type Runner, type State } from "./engine/index.ts"
import { strays, systemRunner } from "./runner.ts"

import { VERSION } from "../version.ts"

const readState = (path: string): State => {
  if (!existsSync(path)) return emptyState()
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as State
    return { leases: raw.leases ?? {}, instances: raw.instances ?? {}, seq: raw.seq ?? 0, events: raw.events ?? [] }
  } catch {
    renameSync(path, `${path}.unreadable-${Date.now()}`)
    return emptyState()
  }
}

const writeState = (path: string, state: State): void => {
  const temp = `${path}.tmp`
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 })
  renameSync(temp, path)
}

export class AlreadyRunning extends Error {}

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const body = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    throw new HttpError(400, "the body is not JSON")
  }
}

const optString = (value: unknown, name: string): string | null => {
  if (value === undefined || value === null) return null
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a string`)
  return value
}

const holderOf = (value: unknown): { id: string; pid: number | null; label: string | null } => {
  if (typeof value !== "object" || value === null) throw new HttpError(400, "holder must be {id, pid?, label?}")
  const raw = value as Record<string, unknown>
  const id = optString(raw.id, "holder.id")
  if (id === null || id === "") throw new HttpError(400, "holder.id is required")
  const pid = raw.pid === undefined || raw.pid === null ? null : Number(raw.pid)
  if (pid !== null && (!Number.isInteger(pid) || pid <= 1)) throw new HttpError(400, "holder.pid must be a process id")
  return { id, pid, label: optString(raw.label, "holder.label") }
}

export type Daemon = { readonly engine: Engine; readonly socket: string; close(): Promise<void> }

export const startDaemon = async (
  opts: { readonly config?: Config; readonly runner?: Runner; readonly socket?: string } = {},
): Promise<Daemon> => {
  const config = opts.config ?? loadConfig()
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
    return await serve(config, opts, () => lock.close())
  } catch (error) {
    lock.close()
    throw error
  }
}

const serve = async (
  config: Config,
  opts: { readonly runner?: Runner; readonly socket?: string },
  unlock: () => void,
): Promise<Daemon> => {
  const statePath = join(config.home, "state.json")
  const socket = opts.socket ?? socketPath(config.home)
  const runner = opts.runner ?? systemRunner()
  const engine = new Engine(config, readState(statePath), runner, (state) => writeState(statePath, state))

  const marked = Object.keys(engine.state.instances).length
    ? await runner.marked()
    : new Map<string, readonly number[]>()
  const route = async (req: IncomingMessage, signal: AbortSignal): Promise<unknown> => {
    const url = new URL(req.url ?? "/", "http://leasehold")
    const parts = url.pathname.split("/").filter((one) => one !== "")
    const method = req.method ?? "GET"
    const q = (name: string): string | null => url.searchParams.get(name)
    const ms = (name: string, fallback: number): number =>
      Math.min(Math.max(Number(q(name) ?? fallback) || 0, 0), 10 * 60_000)

    if (method === "GET" && parts[0] === "health")
      return { ok: true, pid: process.pid, version: VERSION, home: config.home, pools: Object.keys(config.pools) }
    if (method === "GET" && parts[0] === "pools") return engine.pools()
    if (parts[0] === "leases" && parts.length === 1) {
      if (method === "GET") return engine.list({ holder: q("holder"), pool: q("pool"), all: q("all") === "1" })
      if (method === "POST") {
        const input = await body(req)
        return engine.ask({
          pool: optString(input.pool, "pool") ?? "",
          variant: optString(input.variant, "variant"),
          holder: holderOf(input.holder),
          envFile: optString(input.envFile, "envFile"),
          ...(typeof input.keep === "boolean" ? { keep: input.keep } : {}),
        })
      }
    }
    if (parts[0] === "leases" && parts[1] !== undefined) {
      const id = parts[1]
      if (method === "GET" && parts.length === 2) return engine.view(engine.lease(id))
      if (method === "GET" && parts[2] === "wait") return engine.waitSettled(id, ms("timeoutMs", 60_000), signal)
      if (method === "POST" && parts[2] === "using") return engine.using(id)
      if (method === "POST" && parts[2] === "keep") return engine.keep(id, (await body(req)).keep !== false)
      if (method === "POST" && parts[2] === "release")
        return engine.release(id, optString((await body(req)).reason, "reason"))
    }
    if (method === "POST" && parts[0] === "holders" && parts[1] !== undefined && parts[2] === "release")
      return engine.releaseHolder(decodeURIComponent(parts[1]), optString((await body(req)).reason, "reason"))
    if (method === "GET" && parts[0] === "events")
      return engine.eventsSince(Number(q("since") ?? 0), q("holder"), ms("timeoutMs", 0), signal)
    if (method === "POST" && parts[0] === "guard")
      return { refused: guardCommand(config, optString((await body(req)).command, "command") ?? "") }
    if (method === "POST" && parts[0] === "sweep") return { swept: await engine.sweep() }
    if (parts[0] === "strays") {
      const pools = Object.values(config.pools).filter(
        (one) => one.strays !== null && (q("pool") === null || one.name === q("pool")),
      )
      const found = (
        await Promise.all(
          pools.map(async (pool) => (await strays(pool.strays as string)).map((one) => ({ ...one, pool: pool.name }))),
        )
      ).flat()
      if (method === "GET") return found
    }
    if (method === "POST" && parts[0] === "shutdown") {
      setTimeout(() => void close().then(() => process.exit(0)), 50)
      return { ok: true }
    }
    throw new HttpError(404, `no route ${method} ${url.pathname}`)
  }

  const requests = new Set<Promise<void>>()
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const abort = new AbortController()
    res.on("close", () => abort.abort())
    const task = route(req, abort.signal).then(
      (answer) => {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify(answer))
      },
      (error: unknown) => {
        const status = error instanceof HttpError ? error.status : error instanceof LeaseError ? 409 : 500
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: (error as Error).message }))
      },
    )
    requests.add(task)
    void task.finally(() => requests.delete(task))
  })

  if (existsSync(socket)) {
    if (!lstatSync(socket).isSocket()) throw new Error("refusing to replace a non-socket at " + socket)
    // Custom sockets may point to a daemon in a different state directory.
    const { createConnection } = await import("node:net")
    await new Promise<void>((resolve, reject) => {
      const probe = createConnection(socket)
      probe.once("connect", () => {
        probe.destroy()
        reject(new AlreadyRunning("socket already in use"))
      })
      probe.once("error", (err: NodeJS.ErrnoException) => (err.code === "ECONNREFUSED" ? resolve() : reject(err)))
    })
    unlinkSync(socket)
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socket, () => resolve())
  })
  try {
    chmodSync(socket, 0o600)
    engine.recover(marked)
  } catch (error) {
    server.close()
    throw error
  }

  let running: Promise<void> | undefined
  const timer = setInterval(() => {
    running ??= engine
      .tick()
      .catch((error: unknown) => {
        process.stderr.write("tick: " + String(error) + "\n")
      })
      .finally(() => {
        running = undefined
      })
  }, config.tickMs)
  timer.unref()

  async function shutdown() {
    clearInterval(timer)
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()))
    server.closeAllConnections()
    await Promise.all([stopped, running])
    await Promise.allSettled([...requests])
    await engine.drain()
    unlock()
  }
  let closing: Promise<void> | undefined
  const close = () => (closing ??= shutdown())

  return { engine, socket, close }
}
