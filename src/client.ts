// Talks to the machine's daemon, starting it when nobody answers.
import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync } from "node:fs"
import { request } from "node:http"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { defaultHome } from "./config.ts"
import { socketPath } from "./daemon.ts"

export class DaemonError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export type Client = {
  readonly socket: string
  call<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T>
}

export const once = <T>(
  socket: string,
  method: string,
  path: string,
  body: unknown,
  timeoutMs: number,
  token?: string,
): Promise<T> =>
  new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = request(
      {
        socketPath: socket,
        method,
        path,
        headers: {
          ...(payload === undefined ? {} : { "content-type": "application/json" }),
          ...(token ? { authorization: "Bearer " + token } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let parsed: unknown
          try {
            parsed = JSON.parse(text)
          } catch {
            return reject(new DaemonError(res.statusCode ?? 0, text))
          }
          if ((res.statusCode ?? 500) >= 400)
            reject(new DaemonError(res.statusCode ?? 500, (parsed as { error?: string }).error ?? text))
          else resolve(parsed as T)
        })
      },
    )
    req.on("timeout", () => req.destroy(new Error(`leasehold did not answer ${method} ${path} within ${timeoutMs} ms`)))
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })

const CLI = fileURLToPath(new URL("../bin/run.mjs", import.meta.url))

export const spawnDaemon = (home: string, socket = socketPath(home)): void => {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const log = openSync(join(home, "daemon.log"), "a", 0o600)
  const child = spawn(process.execPath, ["--no-warnings", CLI, "daemon"], {
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, LEASEHOLD_HOME: home, LEASEHOLD_SOCKET: socket },
  })
  closeSync(log)
  child.unref()
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const connect = (
  opts: { readonly home?: string; readonly socket?: string; readonly autostart?: boolean } = {},
): Client => {
  const home = opts.home ?? defaultHome()
  const socket = opts.socket ?? socketPath(home)
  const autostart = opts.autostart ?? process.env.LEASEHOLD_AUTOSTART !== "0"
  let starting: Promise<void> | null = null
  const ensure = async (): Promise<void> => {
    try {
      await once(socket, "GET", "/health", undefined, 2_000)
      return
    } catch (error) {
      if (!autostart)
        throw new Error(
          `the leasehold daemon is not running at ${socket}: start it with \`leasehold daemon\` (${(error as Error).message})`,
        )
    }
    spawnDaemon(home, socket)
    for (let waited = 0; waited < 10_000; waited += 100) {
      await sleep(100)
      try {
        await once(socket, "GET", "/health", undefined, 1_000)
        return
      } catch {
        // not yet
      }
    }
    throw new Error(`the leasehold daemon did not come up; see ${join(home, "daemon.log")}`)
  }
  return {
    socket,
    call: async <T>(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<T> => {
      try {
        return await once<T>(socket, method, path, body, timeoutMs)
      } catch (error) {
        if (error instanceof DaemonError) throw error
        const code = (error as NodeJS.ErrnoException).code
        if (code !== "ENOENT" && code !== "ECONNREFUSED") throw error
      }
      starting ??= ensure().finally(() => {
        starting = null
      })
      await starting
      return once<T>(socket, method, path, body, timeoutMs)
    },
  }
}
