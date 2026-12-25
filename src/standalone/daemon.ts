import { chmodSync, lstatSync, existsSync, unlinkSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { loadConfig, socketPath, type Config } from "./config.ts"
import { guardCommand, LeaseError, type Engine, type Runner } from "./engine/index.ts"
import { strays } from "./runner.ts"
import { AlreadyRunning, openPools, localService } from "./runtime.ts"
import { VERSION } from "../version.ts"
export { AlreadyRunning } from "./runtime.ts"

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
  const pools = await openPools(config, opts.runner)
  try {
    return await serve(pools, opts.socket ?? socketPath(config.home))
  } catch (error) {
    await pools.close()
    throw error
  }
}
const serve = async (pools: Awaited<ReturnType<typeof openPools>>, socket: string): Promise<Daemon> => {
  const { engine } = pools
  const { config } = engine
  const service = localService(engine)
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
      if (method === "GET")
        return Promise.all(
          engine
            .list({ holder: q("holder"), pool: q("pool"), all: q("all") === "1" })
            .map((v) => engine.verified(engine.lease(v.id))),
        )
      if (method === "POST") {
        const input = await body(req)
        return service.ask({
          pool: optString(input.pool, "pool") ?? "",
          launch: { workspace: optString(input.workspace, "workspace") ?? process.cwd() },
          variant: optString(input.variant, "variant"),
          holder: holderOf(input.holder),
          envFile: optString(input.envFile, "envFile"),
          ...(typeof input.keep === "boolean" ? { keep: input.keep } : {}),
        })
      }
    }
    if (parts[0] === "leases" && parts[1] !== undefined) {
      const id = parts[1]
      if (method === "GET" && parts.length === 2) return engine.verified(engine.lease(id))
      if (method === "GET" && parts[2] === "wait") {
        await engine.waitSettled(id, ms("timeoutMs", 60_000), signal)
        return engine.verified(engine.lease(id))
      }
      if (method === "POST" && parts[2] === "using") return service.using(id)
      if (method === "POST" && parts[2] === "keep") return service.keep(id, (await body(req)).keep !== false)
      if (method === "POST" && parts[2] === "release")
        return engine.release(id, optString((await body(req)).reason, "reason"))
    }
    if (method === "POST" && parts[0] === "holders" && parts[1] !== undefined && parts[2] === "release")
      return engine.releaseHolder(decodeURIComponent(parts[1]), optString((await body(req)).reason, "reason"))
    if (method === "POST" && parts[0] === "holders" && parts[1] !== undefined && parts[2] === "using") {
      engine.atWork(decodeURIComponent(parts[1]))
      return { ok: true }
    }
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
  } catch (error) {
    server.close()
    throw error
  }

  async function shutdown() {
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()))
    server.closeAllConnections()
    await stopped
    await Promise.allSettled([...requests])
    await pools.close()
  }
  let closing: Promise<void> | undefined
  const close = () => (closing ??= shutdown())

  return { engine, socket, close }
}
