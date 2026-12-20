import { pathToFileURL } from "node:url"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { once } from "../system/socket.ts"
import { pidAlive } from "../system/process.ts"
import { HEARTBEAT_MS, LEASE_PATH, readSession, readLease, type Request } from "../contracts/tend.ts"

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

export async function openSession(socket: string, pid: number | null) {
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
  let sequence = 0
  const rpc = async (command: Request) => {
    const { action, ...args } = command
    const init = action === "open"
    const method = init ? "initialize" : action === "heartbeat" ? "ping" : "tools/call"
    const id = ++sequence
    const params = {
      _meta: { "leasehold.dev/session": true },
      ...(init
        ? {
            protocolVersion: "2025-06-18",
            clientInfo: { name: "leasehold", version: "1" },
            capabilities: {},
            roots: [{ uri: pathToFileURL(command.workspace).href }],
          }
        : method === "tools/call"
          ? { name: action, arguments: args }
          : {}),
    }
    const reply = await once<{
      id: number
      result?: { _meta?: unknown; structuredContent?: unknown }
      error?: { message: string }
    }>(socket, "POST", LEASE_PATH, { jsonrpc: "2.0", id, method, params }, 60_000, token)
    if (reply.id !== id || !reply.result) throw new Error(reply.error?.message ?? "Invalid Tend MCP response")
    return init ? reply.result._meta : reply.result.structuredContent
  }
  const opened = readSession(
    await rpc({
      action: "open",
      workspace: realpathSync(process.env.LEASEHOLD_WORKSPACE || process.cwd()),
    }),
  )
  if (!opened.attached) token = opened.ticket
  const disconnect = async () => {
    if (!opened.attached) await rpc({ action: "close" }).catch(() => undefined)
  }
  if (opened.pools.length === 0) {
    await disconnect()
    throw new Error("No browser or Supabase tools are available to this Tend session.")
  }
  let closed = false
  const heartbeat = opened.attached
    ? null
    : setInterval(() => {
        if (pid !== null && !pidAlive(pid)) {
          process.stdin.destroy()
          return
        }
        void rpc({ action: "heartbeat" }).catch((error: Error) =>
          process.stderr.write("leasehold: " + error.message + "\n"),
        )
      }, HEARTBEAT_MS)
  heartbeat?.unref()

  return {
    attached: opened.attached,
    pools: opened.pools.map((pool) => ({ ...pool, defaultVariant: pool.variants[0]!, description: "" })),
    get closed() {
      return closed
    },
    peek: async (pool: string) => readLease(await rpc({ action: "held", pool })),
    lease: async (pool: string, needs: string) => readLease(await rpc({ action: "lease", pool, needs })),
    release: (pool: string) => rpc({ action: "release", pool }),
    keep: (pool: string, kept: boolean) => rpc({ action: "keep", pool, kept }),
    using: (pool: string) => rpc({ action: "using", pool }),
    async close() {
      if (closed) return
      closed = true
      if (heartbeat) clearInterval(heartbeat)
      await disconnect()
    },
  }
}
export type Session = Awaited<ReturnType<typeof openSession>>
