import { chromeSocket } from "../drivers/index.ts"
import { pidAlive, processes } from "../system/process.ts"
import { writeEnv, clearEnv } from "../system/env.ts"
import { systemMemory } from "../system/memory.ts"
import { systemRoom } from "../system/room.ts"
import { systemPorts } from "../system/ports.ts"
import { CHROME_PATHS, PLAYWRIGHT_BINARIES } from "../core/chrome.ts"
// The machine side of the engine: processes, ports, files.
import { execFile, execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync } from "node:fs"
import { readFile, rm } from "node:fs/promises"
import { createConnection, createServer } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"

import { fill, type ReadyCheck, type Variant } from "./config.ts"
import type { Stray } from "../contracts/leases.ts"
import type { Instance, Runner, Started, Vars } from "./engine/index.ts"

export const MARKER = "LEASEHOLD_INSTANCE"
const POLL_MS = 250

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const sh = (
  command: string,
  timeoutMs = 30_000,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly ok: boolean; readonly out: string }> =>
  new Promise((resolve) => {
    execFile("sh", ["-c", command], { timeout: timeoutMs, env, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ ok: error === null, out: `${stdout}${error === null ? "" : stderr}` }),
    )
  })

const groupAlive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

const killGroup = (pgid: number, signal: NodeJS.Signals): void => {
  if (!Number.isSafeInteger(pgid) || pgid <= 1 || pgid === process.pid) return
  try {
    process.kill(-pgid, signal)
  } catch {
    // already gone
  }
}

const tcpOpen = (host: string, port: number, timeoutMs = 1_000): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = createConnection({ host, port })
    const done = (open: boolean): void => {
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })

const hostPort = (spec: string): { readonly host: string; readonly port: number } => {
  const at = spec.lastIndexOf(":")
  return at === -1
    ? { host: "127.0.0.1", port: Number(spec) }
    : { host: spec.slice(0, at) || "127.0.0.1", port: Number(spec.slice(at + 1)) }
}

const passes = async (check: ReadyCheck, vars: Vars): Promise<boolean> => {
  if ("http" in check) {
    try {
      const answer = await fetch(fill(check.http, vars), { signal: AbortSignal.timeout(2_000) })
      await answer.body?.cancel()
      return check.status === undefined ? answer.ok : answer.status === check.status
    } catch {
      return false
    }
  }
  if ("tcp" in check) {
    const { host, port } = hostPort(fill(check.tcp, vars))
    return tcpOpen(host, port)
  }
  return (await sh(fill(check.command, vars), 10_000)).ok
}

const playwrightChrome = (): string | null => {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), ".cache", "ms-playwright"),
    join(homedir(), "Library", "Caches", "ms-playwright"),
    "/opt/pw-browsers",
  ].filter((one): one is string => one !== undefined && one !== "")
  for (const root of roots) {
    let dirs: string[] = []
    try {
      dirs = readdirSync(root)
        .filter((name) => /^chromium-\d+$/.test(name))
        .sort()
        .reverse()
    } catch {
      continue
    }
    for (const dir of dirs)
      for (const suffix of PLAYWRIGHT_BINARIES) if (existsSync(join(root, dir, suffix))) return join(root, dir, suffix)
  }
  return null
}

// LEASEHOLD_CHROME, then the usual install paths, then a Playwright download.
export const findChrome = (): string | null => {
  const named = process.env.LEASEHOLD_CHROME
  if (named !== undefined && named !== "") return named
  return CHROME_PATHS.find((path) => existsSync(path)) ?? playwrightChrome()
}

const bootIdNow = (): string => {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
  } catch {
    if (process.platform === "darwin")
      return execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], { encoding: "utf8" }).trim()
    return ""
  }
}

export const systemRunner = (opts: { readonly bootId?: string } = {}): Runner => {
  const boot = opts.bootId ?? bootIdNow()
  return {
    now: () => Date.now(),
    bootId: () => boot,
    holderAlive: pidAlive,
    processes,

    ...systemPorts,

    freePort: () =>
      new Promise((resolve, reject) => {
        const server = createServer()
        server.once("error", reject)
        server.listen(0, "127.0.0.1", () => {
          const address = server.address()
          const port = typeof address === "object" && address !== null ? address.port : 0
          server.close(() => resolve(port))
        })
      }),

    start: async (instance, variant, vars): Promise<Started> => {
      mkdirSync(instance.workdir, { recursive: true })
      const log = openSync(join(instance.workdir, "leasehold.log"), "a")
      const server = instance.driver === "server"
      const launch = instance.launch
      const argv = server
        ? [
            "sh",
            "-c",
            (launch?.command ?? "")
              .replaceAll("{{port}}", String(instance.port))
              .replaceAll("{{workdir}}", '"$LEASEHOLD_WORKSPACE"'),
          ]
        : variant.start.map((arg) => fill(arg, vars))
      const route = launch?.readyPath || "/"
      const check = server
        ? { http: "http://127.0.0.1:" + instance.port + (route.startsWith("/") ? route : "/" + route) }
        : variant.ready
      const env = {
        ...process.env,
        ...Object.fromEntries(Object.entries(variant.env).map(([k, v]) => [k, fill(v, vars)])),
        [MARKER]: instance.id,
        ...(server ? { PORT: String(instance.port), LEASEHOLD_WORKSPACE: launch?.workspace } : {}),
      }
      let exited: string | null = null
      const child = spawn(argv[0] as string, argv.slice(1), {
        cwd: server ? launch?.workspace : instance.workdir,
        env,
        detached: true,
        stdio: ["ignore", log, log],
      })
      closeSync(log)
      const spawned = await new Promise<number | string>((resolve) => {
        child.once("spawn", () => resolve(child.pid as number))
        child.once("error", (error) => resolve(`${argv[0]} could not be started: ${error.message}`))
      })
      if (typeof spawned === "string") return { kind: "failed", why: spawned }
      child.once("exit", (code, signal) => {
        exited = signal === null ? `exited with code ${code}` : `was killed by ${signal}`
      })
      child.unref()
      const pgid = spawned
      const fail = async (why: string): Promise<Started> => {
        if (variant.stop !== null) await sh(fill(variant.stop, vars))
        killGroup(pgid, "SIGKILL")
        const tail = await readFile(join(instance.workdir, "leasehold.log"), "utf8").catch(() => "")
        const last = tail.trim().split("\n").slice(-5).join("\n")
        return { kind: "failed", why: last === "" ? why : `${why}. Its last output:\n${last}` }
      }
      if (check === null) {
        await sleep(POLL_MS)
        return exited === null ? { kind: "started", pgid, boot } : fail(`${argv[0]} ${exited} right away`)
      }
      const deadline = Date.now() + variant.readyTimeoutMs
      while (Date.now() < deadline) {
        if (exited !== null && !groupAlive(pgid)) return fail(`${argv[0]} ${exited} before it was ready`)
        if ((await passes(check, vars)) && exited === null) {
          if (instance.driver === "chrome") {
            try {
              const ws = await chromeSocket(instance.port)
              if (exited !== null) return fail("Chrome exited while opening the debugger")
              return { kind: "started", pgid, boot, outputs: { CDP_WS_ENDPOINT: ws } }
            } catch (error) {
              return fail(String(error))
            }
          }
          return { kind: "started", pgid, boot }
        }
        await sleep(POLL_MS)
      }
      return fail(`it was not ready within ${Math.round(variant.readyTimeoutMs / 1000)} s`)
    },

    stop: async (instance, variant, vars) => {
      if (variant.stop !== null) await sh(fill(variant.stop, vars))
      if (instance.pgid === null) return
      const pgid = instance.pgid
      killGroup(pgid, "SIGTERM")
      for (let waited = 0; waited < 5_000 && groupAlive(pgid); waited += 100) await sleep(100)
      killGroup(pgid, "SIGKILL")
    },

    alive: (instance) => instance.pgid !== null && groupAlive(instance.pgid),

    activity: async (variant, vars) => {
      const activity = variant.activity
      if (activity === null) return null
      if ("cdp" in activity) {
        try {
          const answer = await fetch(`${fill(activity.cdp, vars)}/json/list`, { signal: AbortSignal.timeout(2_000) })
          const targets = (await answer.json()) as readonly {
            readonly id?: string
            readonly url?: string
            readonly type?: string
          }[]
          return targets
            .map((one) => `${one.type}:${one.id}:${one.url}`)
            .sort()
            .join("|")
        } catch {
          return null
        }
      }
      const out = await sh(fill(activity.command, vars), 10_000)
      return out.ok ? out.out.trim() : null
    },

    room: systemRoom,

    memoryMb: async (instance) => {
      if (instance.pgid === null) return null
      return systemMemory.groupMb(instance.pgid)
    },

    marked: async () => {
      const found = new Map<string, Set<number>>()
      const add = (id: string, pgid: number): void => {
        if (!Number.isFinite(pgid) || pgid <= 1 || pgid === process.pid) return
        const set = found.get(id) ?? new Set<number>()
        set.add(pgid)
        found.set(id, set)
      }
      if (existsSync("/proc/self/environ")) {
        for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
          try {
            const environ = readFileSync(`/proc/${pid}/environ`, "utf8")
            const entry = environ.split("\0").find((one) => one.startsWith(MARKER + "="))
            if (!entry) continue
            const id = entry.slice(MARKER.length + 1)
            const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
            const pgid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2])
            add(id, pgid)
          } catch {
            // gone, or not ours
          }
        }
      } else {
        const out = await sh("ps -axwwE -o pgid=,command=", 10_000)
        for (const line of out.out.split("\n")) {
          const match = /\sLEASEHOLD_INSTANCE=([a-z0-9_-]+)(?:\s|$)/.exec(line)
          if (match !== null) add(match[1] as string, Number(line.trim().split(/\s+/)[0]))
        }
      }
      return new Map([...found].map(([id, set]) => [id, [...set]]))
    },

    killGroups: (pgids) => {
      for (const pgid of pgids) killGroup(pgid, "SIGKILL")
    },

    shell: (command) => sh(command),

    writeEnv,
    clearEnv,

    removeDir: async (path) => {
      await rm(path, { recursive: true, force: true }).catch(() => undefined)
    },

    resolve: async (name) => {
      if (name === "chrome") return findChrome()
      const env = process.env[`LEASEHOLD_${name.toUpperCase()}`]
      return env !== undefined && env !== "" ? env : null
    },
  }
}

// Processes that look like a pool's resource but carry no leasehold mark: what agents
// started on their own. Reported for manual review only.
export const strays = async (pattern: string): Promise<readonly Stray[]> => {
  const out = await sh("ps -axww -o pid=,pgid=,command=", 10_000)
  if (!out.ok) return []
  const marked = new Set<number>()
  if (existsSync("/proc/self/environ")) {
    for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
      try {
        if (readFileSync(`/proc/${pid}/environ`, "utf8").includes(`${MARKER}=`)) marked.add(Number(pid))
      } catch {
        // gone
      }
    }
  }
  const regex = new RegExp(pattern)
  const found = out.out
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({
      pid: Number(m[1]),
      pgid: Number(m[2]),
      command: m[3] as string,
    }))
    .filter(
      (one) =>
        regex.test(one.command) &&
        !marked.has(one.pid) &&
        !one.command.includes(`${MARKER}=`) &&
        !one.command.includes("--leasehold-lease=") &&
        one.pid !== process.pid,
    )
  const memory = await systemMemory.processMb(found.map((one) => one.pid))
  return found.map((one) => {
    const mb = memory.get(one.pid)
    return { ...one, memoryMb: mb === undefined ? null : Math.round(mb) }
  })
}
