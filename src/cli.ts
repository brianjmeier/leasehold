// leasehold <command>: the daemon, the MCP server, and everything an agent or a person
// does by hand.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { parseArgs } from "node:util"

import { defaultConfigPath, defaultHome, loadConfig } from "./standalone/config.ts"
import { hearAtWork, tendClient } from "./tend/service.ts"
import { tendSocket } from "./tend/session.ts"
import { connect, sayAtWork } from "./standalone/client.ts"
import { standaloneService } from "./standalone/service.ts"
import { duration } from "./standalone/engine/views.ts"
import { guardCommand } from "./standalone/guard.ts"
import type { LeaseEvent, LeaseView, PoolView, Stray } from "./contracts/leases.ts"
import { defaultMcpOptions } from "./mcp/options.ts"
import { serveMcp } from "./mcp/server.ts"

const HELP = `Leasehold is a standalone MCP server for local browsers, databases and other processes.

  leasehold mcp                        connect an agent over stdio
  leasehold pools                      show available pools and queue sizes
  leasehold lease chrome headless      borrow a browser from the built-in pool

Clients share a local daemon that starts on demand.

  leasehold mcp [--pools a,b] [--holder ID] [--holder-pid N] [--wait-ms N] [--prefix P] [--admin]
  leasehold daemon                     run the machine's daemon in the foreground
  leasehold lease POOL [VARIANT] [--env-file F] [--keep] [--wait-ms N] [--holder ID] [--holder-pid N] [--json]
  leasehold wait LEASE [--wait-ms N]   wait until a lease is ready or failed (exit 0 ready)
  leasehold using LEASE                say you still need it (and bring a stopped one back)
  leasehold keep LEASE [--off]         hold it without being asked for it, or end that
  leasehold release LEASE | --holder ID
  leasehold list [--all] [--pool P] [--holder ID] [--json]
  leasehold pools [--json]
  leasehold events [--follow] [--holder ID]
  leasehold guard [--command CMD]      check a command or a PreToolUse hook on stdin
        [--holder ID]                  and say that this holder is at work
  leasehold sweep                      kill marked processes no lease owns
  leasehold strays [--pool P]          list processes started outside Leasehold
  leasehold config                     print the parsed config
  leasehold stop                       stop the daemon (leased resources keep running)

Configuration  ${defaultConfigPath()} (LEASEHOLD_CONFIG)
State          ${defaultHome()} (LEASEHOLD_HOME)
Exit codes for lease and wait are 0 for ready, 3 for pending and 1 for failed or released.

Optional integration
  leasehold mcp --tend                 require the existing Tend daemon
  Plain mcp detects Tend at its default location. LEASEHOLD_TEND_SOCKET overrides the path.`

const SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "env",
  "timeout",
  "nohup",
  "sudo",
  "xargs",
  "npx",
  "bunx",
  "node",
  "leasehold",
])

// The agent that runs this command: the first ancestor that is not a shell or a wrapper.
// A Bash tool's shell dies right after the command; the agent outlives it.
const agentPid = (): number | null => {
  let pid = process.ppid
  for (let depth = 0; depth < 8 && pid > 1; depth += 1) {
    let line: string
    try {
      line = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" }).trim()
    } catch {
      return null
    }
    const match = /^(\d+)\s+(.*)$/.exec(line)
    if (match === null) return null
    if (!SHELLS.has(basename(match[2] as string).replace(/^-/, ""))) return pid
    pid = Number(match[1])
  }
  return null
}

const holderFrom = (values: {
  holder?: string | undefined
  "holder-pid"?: string | undefined
}): { id: string; pid: number | null; label: string | null } => {
  const named = values["holder-pid"] ?? process.env.LEASEHOLD_HOLDER_PID
  const pid = named !== undefined ? Number(named) : agentPid()
  return {
    id: values.holder ?? process.env.LEASEHOLD_HOLDER ?? `pid:${pid ?? process.ppid}`,
    pid: pid !== null && Number.isInteger(pid) && pid > 1 ? pid : null,
    label: process.env.LEASEHOLD_HOLDER_LABEL ?? null,
  }
}

const exitFor = (view: LeaseView): number =>
  view.state === "ready" ? 0 : view.state === "queued" || view.state === "starting" || view.state === "stopped" ? 3 : 1

const show = (view: LeaseView, json: boolean): void => {
  process.stdout.write(json ? `${JSON.stringify(view, null, 2)}\n` : `${view.message}\n`)
}

const main = async (argv: readonly string[]): Promise<number> => {
  const [command, ...rest] = argv
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      all: { type: "boolean" },
      keep: { type: "boolean" },
      off: { type: "boolean" },
      follow: { type: "boolean" },
      admin: { type: "boolean" },
      tend: { type: "boolean" },
      supervised: { type: "boolean" },
      pool: { type: "string" },
      pools: { type: "string" },
      holder: { type: "string" },
      "holder-pid": { type: "string" },
      "env-file": { type: "string" },
      "wait-ms": { type: "string" },
      prefix: { type: "string" },
      command: { type: "string" },
    },
  })
  if (values.tend && command !== "mcp") throw new Error("--tend is an MCP option")
  const json = values.json === true
  if (values.supervised) throw new Error("A supervisor must use bin/leasehold mcp --supervised without other flags")
  const socket = tendSocket(values.tend === true)
  // The standalone management commands must not autostart a competing daemon.
  if (socket && command && !["mcp", "help", "--help", "-h", "config", "guard", "stop"].includes(command))
    throw new Error(
      "Tend owns these pools. Use leasehold mcp --tend. Set LEASEHOLD_HOME for an independent installation.",
    )
  const client = connect(command === "stop" ? { autostart: false } : {})
  const waitMs = values["wait-ms"] !== undefined ? Number(values["wait-ms"]) : 60_000

  switch (command) {
    case "daemon": {
      const { AlreadyRunning, startDaemon } = await import("./standalone/daemon.ts")
      try {
        const daemon = await startDaemon()
        process.stderr.write(`leasehold ${process.pid} serving ${daemon.socket}\n`)
        const stop = (): void => void daemon.close().then(() => process.exit(0))
        process.on("SIGINT", stop)
        process.on("SIGTERM", stop)
        await new Promise(() => undefined)
      } catch (error) {
        if (error instanceof AlreadyRunning) {
          process.stderr.write(`${error.message}\n`)
          return 0
        }
        throw error
      }
      return 0
    }
    case "mcp": {
      const defaults = defaultMcpOptions()
      const pid = values["holder-pid"] !== undefined ? Number(values["holder-pid"]) : defaults.holder.pid
      const options = {
        ...defaults,
        holder: { ...defaults.holder, ...(values.holder !== undefined ? { id: values.holder } : {}), pid },
        pools: values.pools !== undefined ? values.pools.split(",").map((one) => one.trim()) : defaults.pools,
        waitMs: values["wait-ms"] !== undefined ? waitMs : defaults.waitMs,
        prefix: values.prefix ?? defaults.prefix,
        admin: values.admin === true || defaults.admin,
      }
      if (!socket) await serveMcp(standaloneService(client), options)
      else {
        if (options.admin) throw new Error("Tend controls administration of its own pools.")
        const proxy = await tendClient(socket, options.holder, defaultHome())
        try {
          await serveMcp(proxy, {
            ...options,
            notify: false,
            instructions:
              options.instructions ??
              "Tend shares the Leasehold pools. Call lease, use lease_wait if it is building or queued, and release when done. A Tendy and its attached clients share the same live lease. Releasing it affects that Tendy.",
          })
        } finally {
          await proxy.close()
        }
      }
      return 0
    }
    case "lease": {
      const [pool, variant] = positionals
      if (pool === undefined) throw new Error("usage: leasehold lease POOL [VARIANT]")
      let view = await client.call<LeaseView>("POST", "/leases", {
        pool,
        variant: variant ?? null,
        envFile: values["env-file"] ? resolve(values["env-file"]) : null,
        holder: holderFrom(values),
        workspace: process.env.LEASEHOLD_WORKSPACE || process.cwd(),
        ...(values.keep === true ? { keep: true } : {}),
      })
      if ((view.state === "queued" || view.state === "starting") && waitMs > 0)
        view = await client.call<LeaseView>(
          "GET",
          `/leases/${view.id}/wait?timeoutMs=${waitMs}`,
          undefined,
          waitMs + 10_000,
        )
      show(view, json)
      return exitFor(view)
    }
    case "wait": {
      const id = positionals[0] ?? ""
      const view = await client.call<LeaseView>(
        "GET",
        `/leases/${encodeURIComponent(id)}/wait?timeoutMs=${waitMs}`,
        undefined,
        waitMs + 10_000,
      )
      show(view, json)
      return exitFor(view)
    }
    case "using":
    case "keep":
    case "release": {
      if (command === "release" && positionals[0] === undefined && values.holder !== undefined) {
        const views = await client.call<readonly LeaseView[]>(
          "POST",
          `/holders/${encodeURIComponent(values.holder)}/release`,
          { reason: "released by hand" },
        )
        process.stdout.write(`Released ${views.length} lease(s).\n`)
        return 0
      }
      const id = encodeURIComponent(positionals[0] ?? "")
      const view =
        command === "using"
          ? await client.call<LeaseView>("POST", `/leases/${id}/using`)
          : command === "keep"
            ? await client.call<LeaseView>("POST", `/leases/${id}/keep`, { keep: values.off !== true })
            : await client.call<LeaseView>("POST", `/leases/${id}/release`, { reason: "released by hand" })
      show(view, json)
      return 0
    }
    case "list": {
      const query = new URLSearchParams()
      if (values.all === true) query.set("all", "1")
      if (values.pool !== undefined) query.set("pool", values.pool)
      if (values.holder !== undefined) query.set("holder", values.holder)
      const views = await client.call<readonly LeaseView[]>("GET", `/leases?${query}`)
      if (json) process.stdout.write(`${JSON.stringify(views, null, 2)}\n`)
      else if (views.length === 0) process.stdout.write("No leases.\n")
      else
        for (const one of views)
          process.stdout.write(
            `${one.id}  ${one.pool}/${one.variant}  ${one.state.padEnd(8)}  ${one.holder.label ?? one.holder.id}${one.port === null ? "" : `  :${one.port}`}${one.idleLeftMs === null ? "" : `  idle in ${Math.round(one.idleLeftMs / 60_000)} min`}${one.stoppedForMs === undefined ? "" : `  for ${duration(one.stoppedForMs)}`}${one.diskMb === undefined ? "" : `  ${one.diskMb} MB`}${one.reason === null ? "" : `  (${one.reason})`}${one.projectChanged ? "  its project changed since" : ""}\n`,
          )
      return 0
    }
    case "pools": {
      const pools = await client.call<readonly PoolView[]>("GET", "/pools")
      if (json) process.stdout.write(`${JSON.stringify(pools, null, 2)}\n`)
      else
        for (const one of pools)
          process.stdout.write(
            `${one.name}  ${one.running}/${one.maxRunning} running, ${one.waiting} waiting  [${one.variants.join(" | ")}]  ${one.mode}, idle ${one.idlePolicy} after ${Math.round(one.idleMs / 60_000)} min\n`,
          )
      return 0
    }
    case "events": {
      const holder = values.holder === undefined ? "" : `&holder=${encodeURIComponent(values.holder)}`
      let since =
        values.follow === true
          ? (await client.call<{ seq: number }>("GET", "/events?since=999999999999&timeoutMs=0")).seq
          : 0
      do {
        const got = await client.call<{ seq: number; events: readonly LeaseEvent[] }>(
          "GET",
          `/events?since=${since}${holder}&timeoutMs=${values.follow === true ? 30_000 : 0}`,
          undefined,
          40_000,
        )
        for (const event of got.events)
          process.stdout.write(
            `${new Date(event.at).toISOString()} ${event.kind.padEnd(8)} ${event.lease} ${event.holder}: ${event.message.split("\n")[0]}\n`,
          )
        since = got.seq
      } while (values.follow === true)
      return 0
    }
    case "guard": {
      // Reads the config itself, so a guard works (and stays fast) with no daemon running.
      const config = loadConfig()
      if (values.command !== undefined) {
        const refused = guardCommand(config, values.command)
        if (refused !== null) process.stderr.write(`${refused.say}\n`)
        return refused === null ? 0 : 2
      }
      const hook = JSON.parse(readFileSync(0, "utf8") || "{}") as {
        tool_name?: string
        tool_input?: { command?: unknown }
      }
      const cmd = typeof hook.tool_input?.command === "string" ? hook.tool_input.command : null
      const refused = cmd === null ? null : guardCommand(config, cmd)
      if (values.holder !== undefined) {
        // Tend's own Tendy has no bridge that listens: Tend speaks for it.
        if (socket) hearAtWork(defaultHome(), values.holder)
        else await sayAtWork(values.holder)
      }
      if (refused !== null)
        process.stdout.write(
          `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refused.say } })}\n`,
        )
      return 0
    }
    case "sweep": {
      const out = await client.call<{ swept: readonly string[] }>("POST", "/sweep")
      process.stdout.write(
        out.swept.length === 0
          ? "Nothing to sweep (an unknown mark is swept only after the grace period).\n"
          : `Swept ${out.swept.join(", ")}\n`,
      )
      return 0
    }
    case "strays": {
      const query = values.pool === undefined ? "" : `?pool=${encodeURIComponent(values.pool)}`
      const found = await client.call<readonly (Stray & { pool: string })[]>(
        "GET",
        `/strays${query}`,
      )
      for (const one of found) {
        const memory = one.memoryMb === null ? "memory unknown" : `${one.memoryMb} MB`
        process.stdout.write(`${one.pool}  ${one.pid}  ${memory}  ${one.command.slice(0, 140)}\n`)
      }
      const total = found.reduce((sum, one) => sum + (one.memoryMb ?? 0), 0)
      process.stdout.write(`${found.length} stray process(es), ${total} MB.\n`)
      return 0
    }
    case "config": {
      process.stdout.write(`${JSON.stringify(loadConfig(), null, 2)}\n`)
      return 0
    }
    case "stop": {
      await client.call("POST", "/shutdown").catch(() => undefined)
      return 0
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(`${HELP}\n`)
      return 0
    default:
      process.stderr.write(`unknown command ${command}\n\n${HELP}\n`)
      return 64
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`leasehold: ${(error as Error).message}\n`)
    process.exit(1)
  },
)
