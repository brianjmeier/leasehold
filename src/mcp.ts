// The MCP face of leasehold. Each agent runs its own stdio server; all of them share the
// machine's daemon, so the pools are the machine's, not the agent's.
import { realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative } from "node:path"
import { hostname } from "node:os"
import { createInterface } from "node:readline"

import type { Client } from "./client.ts"
import type { LeaseEvent, LeaseView, PoolView } from "./engine.ts"
import { VERSION } from "./daemon.ts"

export type McpOptions = {
  readonly holder: { readonly id: string; readonly pid: number | null; readonly label: string | null }
  // Only these pools are offered (null: every pool the daemon has).
  readonly pools: readonly string[] | null
  // How long `lease` waits for ready before it answers with the lease as it stands.
  readonly waitMs: number
  readonly prefix: string
  // Adds tools that act on any holder's lease: release_for, sweep, strays.
  readonly admin: boolean
  // Sends lease events (ready, reaped, asked to give back) as MCP log notifications.
  readonly notify: boolean
  readonly instructions: string | null
}

export const defaultMcpOptions = (env: NodeJS.ProcessEnv = process.env): McpOptions => {
  const pid = env.LEASEHOLD_HOLDER_PID !== undefined ? Number(env.LEASEHOLD_HOLDER_PID) : process.ppid
  return {
    holder: {
      id: env.LEASEHOLD_HOLDER ?? `${hostname()}:pid:${pid}`,
      pid: Number.isInteger(pid) && pid > 1 ? pid : null,
      label: env.LEASEHOLD_HOLDER_LABEL ?? null,
    },
    pools:
      env.LEASEHOLD_POOLS !== undefined && env.LEASEHOLD_POOLS !== ""
        ? env.LEASEHOLD_POOLS.split(",").map((one) => one.trim())
        : null,
    waitMs: env.LEASEHOLD_WAIT_MS !== undefined ? Number(env.LEASEHOLD_WAIT_MS) : 60_000,
    prefix: env.LEASEHOLD_TOOL_PREFIX ?? "",
    admin: env.LEASEHOLD_ADMIN === "1",
    notify: env.LEASEHOLD_NOTIFY !== "0",
    instructions: env.LEASEHOLD_INSTRUCTIONS ?? null,
  }
}

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }
type Tool = {
  readonly name: string
  readonly description: string
  readonly inputSchema: Json
  readonly call: (
    input: Record<string, unknown>,
  ) => Promise<{ readonly text: string; readonly data: unknown; readonly isError?: boolean }>
}

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]

const leaseText = (view: LeaseView): string =>
  `${view.message}\n\n${JSON.stringify({ lease: view.id, state: view.state, outputs: view.outputs, envFile: view.envFile, idleLeftMs: view.idleLeftMs, position: view.position })}`

export const serveMcp = async (
  client: Client,
  options: McpOptions,
  io: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream } = {
    input: process.stdin,
    output: process.stdout,
  },
): Promise<void> => {
  const send = (message: unknown): void => {
    io.output.write(`${JSON.stringify(message)}\n`)
  }
  const offered = (pool: string): boolean => options.pools === null || options.pools.includes(pool)
  const envFile = (input: unknown): string | null => {
    if (input == null) return null
    if (typeof input !== "string" || !isAbsolute(input) || !/^\.env(?:[.-][\w.-]+)?$/.test(basename(input)))
      throw new Error("expected an absolute .env file path")
    const root = realpathSync(process.env.LEASEHOLD_ENV_ROOT || process.cwd())
    const dir = realpathSync(dirname(input))
    if (relative(root, dir).split("/")[0] === "..") throw new Error("env file outside the workspace")
    return join(dir, basename(input))
  }
  const allPools = async (): Promise<readonly PoolView[]> => {
    const pools = await client.call<readonly PoolView[]>("GET", "/pools")
    return options.pools === null ? pools : pools.filter((one) => options.pools?.includes(one.name))
  }
  const mine = async (id: string): Promise<LeaseView> => {
    const view = await client.call<LeaseView>("GET", `/leases/${encodeURIComponent(id)}`)
    if (!offered(view.pool)) throw new Error("pool not offered here")
    if (!options.admin && view.holder.id !== options.holder.id)
      throw new Error(`lease ${id} is not yours; you hold only your own leases`)
    return view
  }
  const leaseArg = (input: Record<string, unknown>): string => {
    if (typeof input.lease !== "string" || !/^l-[0-9a-f]{8}$/.test(input.lease))
      throw new Error("lease is required: the id `lease` answered with")
    return input.lease
  }

  let pools: readonly PoolView[] = []
  try {
    pools = await allPools()
  } catch (error) {
    process.stderr.write(`leasehold: could not reach the daemon yet: ${(error as Error).message}\n`)
  }
  const poolNames = pools.map((one) => one.name)
  const poolLines = pools
    .map(
      (one) =>
        `- ${one.name} (${one.variants.join(" | ")}, default ${one.defaultVariant})${one.description === "" ? "" : `: ${one.description}`}`,
    )
    .join("\n")
  const name = (bare: string): string => `${options.prefix}${bare}`

  const tools: Tool[] = [
    {
      name: name("lease"),
      description: `Lease a resource from this machine's shared pools instead of starting it yourself. Pools:\n${poolLines}\nIt answers once the resource is ready (or after waitMs with the lease as it stands: then call ${name("lease_wait")}). Asking again for the same pool and variant returns the lease you already hold. Unused leases are taken back on their own; release yours when done.`,
      inputSchema: {
        type: "object",
        properties: {
          pool: poolNames.length > 0 ? { type: "string", enum: poolNames } : { type: "string" },
          variant: {
            type: "string",
            description: "Which kind of the pool's resource; the pool's default when left out.",
          },
          envFile: {
            type: "string",
            description:
              "Absolute path of a workspace .env or .env.* file to write the connection values into (between leasehold markers, taken out when the lease ends).",
          },
          keep: {
            type: "boolean",
            description: "Exempt it from idle reclaim. Use only for long work that does not touch it for a while.",
          },
          waitMs: {
            type: "number",
            description: `How long to wait for ready before answering (default ${options.waitMs}).`,
          },
        },
        required: ["pool"],
        additionalProperties: false,
      },
      call: async (input) => {
        const pool = String(input.pool ?? "")
        if (options.pools !== null && !options.pools.includes(pool))
          throw new Error(`pool ${pool} is not offered here; pools: ${options.pools.join(", ")}`)
        let view = await client.call<LeaseView>("POST", "/leases", {
          pool,
          variant: input.variant ?? null,
          envFile: envFile(input.envFile),
          holder: options.holder,
          ...(typeof input.keep === "boolean" ? { keep: input.keep } : {}),
        })
        const waitMs = typeof input.waitMs === "number" ? input.waitMs : options.waitMs
        if ((view.state === "queued" || view.state === "starting") && waitMs > 0)
          view = await client.call<LeaseView>(
            "GET",
            `/leases/${view.id}/wait?timeoutMs=${waitMs}`,
            undefined,
            waitMs + 10_000,
          )
        return { text: leaseText(view), data: view, isError: view.state === "failed" }
      },
    },
    {
      name: name("lease_wait"),
      description: "Wait for a lease that is queued or starting to become ready (or fail).",
      inputSchema: {
        type: "object",
        properties: { lease: { type: "string" }, waitMs: { type: "number" } },
        required: ["lease"],
        additionalProperties: false,
      },
      call: async (input) => {
        const id = leaseArg(input)
        await mine(id)
        const waitMs = typeof input.waitMs === "number" ? input.waitMs : options.waitMs
        const view = await client.call<LeaseView>(
          "GET",
          `/leases/${encodeURIComponent(id)}/wait?timeoutMs=${waitMs}`,
          undefined,
          waitMs + 10_000,
        )
        return { text: leaseText(view), data: view, isError: view.state === "failed" }
      },
    },
    {
      name: name("held"),
      description: "What you hold: each lease with its state, connection values and time left before idle reclaim.",
      inputSchema: {
        type: "object",
        properties: options.admin ? { everyone: { type: "boolean" } } : {},
        additionalProperties: false,
      },
      call: async (input) => {
        const holder =
          options.admin && input.everyone === true ? "" : `?holder=${encodeURIComponent(options.holder.id)}`
        const views = (await client.call<readonly LeaseView[]>("GET", `/leases${holder}`)).filter((view) =>
          offered(view.pool),
        )
        return {
          text:
            views.length === 0
              ? "You hold no leases."
              : views.map((one) => `- ${one.message.split("\n")[0]}`).join("\n"),
          data: views,
        }
      },
    },
    {
      name: name("using"),
      description:
        "Say you are still using a lease: it counts as use, answers a request to give it back, and brings a stopped one back up.",
      inputSchema: {
        type: "object",
        properties: { lease: { type: "string" } },
        required: ["lease"],
        additionalProperties: false,
      },
      call: async (input) => {
        const id = leaseArg(input)
        await mine(id)
        const view = await client.call<LeaseView>("POST", `/leases/${encodeURIComponent(id)}/using`)
        return { text: leaseText(view), data: view }
      },
    },
    {
      name: name("keep"),
      description: "Keep a lease from idle reclaim (keep: true), or let idle reclaim take it again (keep: false).",
      inputSchema: {
        type: "object",
        properties: { lease: { type: "string" }, keep: { type: "boolean" } },
        required: ["lease", "keep"],
        additionalProperties: false,
      },
      call: async (input) => {
        const id = leaseArg(input)
        await mine(id)
        const view = await client.call<LeaseView>("POST", `/leases/${encodeURIComponent(id)}/keep`, {
          keep: input.keep !== false,
        })
        return { text: leaseText(view), data: view }
      },
    },
    {
      name: name("release"),
      description: "Give a lease back as soon as you are done with it (or every lease you hold, with all: true).",
      inputSchema: {
        type: "object",
        properties: { lease: { type: "string" }, all: { type: "boolean" } },
        additionalProperties: false,
      },
      call: async (input) => {
        if (input.all === true) {
          const held = await client.call<readonly LeaseView[]>(
            "GET",
            `/leases?holder=${encodeURIComponent(options.holder.id)}`,
          )
          const views = await Promise.all(
            held
              .filter((view) => offered(view.pool))
              .map((view) =>
                client.call<LeaseView>("POST", `/leases/${view.id}/release`, { reason: "released by its holder" }),
              ),
          )
          return { text: `Released ${views.length} lease(s).`, data: views }
        }
        const id = leaseArg(input)
        await mine(id)
        const view = await client.call<LeaseView>("POST", `/leases/${encodeURIComponent(id)}/release`, {
          reason: "released by its holder",
        })
        return { text: view.message, data: view }
      },
    },
  ]
  if (options.admin) {
    tools.push({
      name: name("release_for"),
      description: "Release anyone's lease (supervisors only).",
      inputSchema: {
        type: "object",
        properties: { lease: { type: "string" }, reason: { type: "string" } },
        required: ["lease"],
        additionalProperties: false,
      },
      call: async (input) => {
        const id = leaseArg(input)
        await mine(id)
        const view = await client.call<LeaseView>("POST", `/leases/${id}/release`, {
          reason:
            typeof input.reason === "string"
              ? input.reason
              : `released by ${options.holder.label ?? options.holder.id}`,
        })
        return { text: view.message, data: view }
      },
    })
    if (options.pools === null)
      tools.push(
        {
          name: name("sweep"),
          description: "Kill what carries a leasehold mark but belongs to no lease, now instead of at the next sweep.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          call: async () => {
            const swept = await client.call<{ swept: readonly string[] }>("POST", "/sweep")
            return {
              text: swept.swept.length === 0 ? "Nothing to sweep." : `Swept ${swept.swept.join(", ")}.`,
              data: swept,
            }
          },
        },
        {
          name: name("strays"),
          description: "List processes that look like a pool's resource but were started outside leasehold.",
          inputSchema: { type: "object", properties: { pool: { type: "string" } }, additionalProperties: false },
          call: async (input) => {
            const query = typeof input.pool === "string" ? `?pool=${encodeURIComponent(input.pool)}` : ""
            const found = await client.call<readonly { pid: number; rssMb: number; command: string }[]>(
              "GET",
              `/strays${query}`,
            )
            return {
              text:
                found.length === 0
                  ? "No strays."
                  : `Found ${found.length}, ${found.reduce((sum, one) => sum + one.rssMb, 0)} MB:\n${found.map((one) => `${one.pid} ${one.rssMb} MB ${one.command.slice(0, 160)}`).join("\n")}`,
              data: found,
            }
          },
        },
      )
  }

  const instructions =
    options.instructions ??
    `This machine lends shared resources (${poolNames.join(", ") || "none configured"}) through ${name("lease")}. Never start these yourself (no direct Chrome/Chromium launches, no database stacks of your own): lease one, use the connection values it gives you, and ${name("release")} it when done. Unused leases are reclaimed on their own, and leases end when you exit.`

  let ready = false
  let seq = 0
  const follow = async (): Promise<void> => {
    try {
      seq = (await client.call<{ seq: number }>("GET", "/events?since=999999999999&timeoutMs=0")).seq
    } catch {
      // the daemon may not be up yet; start from 0 against our own holder
    }
    for (;;) {
      try {
        const got = await client.call<{ seq: number; events: readonly LeaseEvent[] }>(
          "GET",
          `/events?since=${seq}&holder=${encodeURIComponent(options.holder.id)}&timeoutMs=30000`,
          undefined,
          40_000,
        )
        seq = got.seq
        if (ready)
          for (const event of got.events)
            if (offered(event.pool))
              send({
                jsonrpc: "2.0",
                method: "notifications/message",
                params: {
                  level:
                    event.kind === "failed" || event.kind === "killed" || event.kind === "asked" ? "warning" : "info",
                  logger: "leasehold",
                  data: event.message,
                },
              })
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 5_000))
      }
    }
  }
  if (options.notify) void follow()

  const handle = async (message: {
    id?: string | number
    method?: string
    params?: Record<string, unknown>
  }): Promise<void> => {
    const { id, method, params } = message
    if (id === undefined || method === undefined) {
      if (method === "notifications/initialized") ready = true
      return
    }
    const reply = (result: unknown): void => send({ jsonrpc: "2.0", id, result })
    try {
      if (method === "initialize") {
        const asked = typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOLS[0]
        reply({
          protocolVersion: PROTOCOLS.includes(asked as string) ? asked : PROTOCOLS[0],
          capabilities: { tools: {}, logging: {} },
          serverInfo: { name: "leasehold", version: VERSION },
          instructions,
        })
      } else if (method === "ping" || method === "logging/setLevel") reply({})
      else if (method === "tools/list") reply({ tools: tools.map(({ call: _call, ...tool }) => tool) })
      else if (method === "tools/call") {
        const tool = tools.find((one) => one.name === params?.name)
        if (tool === undefined)
          return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `no tool ${String(params?.name)}` } })
        try {
          const out = await tool.call((params?.arguments as Record<string, unknown> | undefined) ?? {})
          reply({
            content: [{ type: "text", text: out.text }],
            structuredContent: { result: out.data },
            isError: out.isError === true,
          })
        } catch (error) {
          reply({ content: [{ type: "text", text: (error as Error).message }], isError: true })
        }
      } else send({ jsonrpc: "2.0", id, error: { code: -32601, message: `no method ${method}` } })
    } catch (error) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: (error as Error).message } })
    }
  }

  const lines = createInterface({ input: io.input })
  for await (const line of lines) {
    if (line.trim() === "") continue
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })
      continue
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } })
      continue
    }
    void handle(message as { id?: string | number; method?: string; params?: Record<string, unknown> })
  }
}
