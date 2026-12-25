// Talks to the machine's daemon, starting it when nobody answers.
import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync } from "node:fs"
import { DaemonError, once } from "../system/socket.ts"
export { DaemonError, once } from "../system/socket.ts"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { defaultHome, socketPath } from "./config.ts"

export type Client = {
  readonly socket: string
  call<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T>
}

const CLI = fileURLToPath(new URL("../../bin/run.mjs", import.meta.url))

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

const HEARD_WITHIN_MS = 100

// Tells a daemon that already runs that the holder is at work. Nobody waits longer for it than
// this, and it starts none: what is said once is said again before the next command.
export const sayAtWork = (holder: string, socket = socketPath(defaultHome())): Promise<void> =>
  Promise.race([
    once(socket, "POST", `/holders/${encodeURIComponent(holder)}/using`, undefined, HEARD_WITHIN_MS),
    new Promise((resolve) => setTimeout(resolve, HEARD_WITHIN_MS).unref()),
  ]).then(
    () => undefined,
    () => undefined,
  )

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
