import { realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative } from "node:path"
import { projectChangedWords, type LeaseService, type LeaseView, type PoolInfo } from "../contracts/leases.ts"
import type { McpOptions } from "./options.ts"

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }
export type Tool = {
  readonly name: string
  readonly description: string
  readonly inputSchema: Json
  readonly call: (
    input: Record<string, unknown>,
  ) => Promise<{ readonly text: string; readonly data: unknown; readonly isError?: boolean }>
}

const leaseText = (view: LeaseView): string =>
  `${view.message}\n\n${JSON.stringify({ lease: view.id, state: view.state, outputs: view.outputs, envFile: view.envFile, idleLeftMs: view.idleLeftMs, position: view.position })}`

function waitFor(value: unknown, fallback: number) {
  const ms = value ?? fallback
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) throw new Error("waitMs must be a nonnegative number")
  return Math.min(ms, 600_000)
}

export async function leaseTools(client: LeaseService, options: McpOptions) {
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
  const allPools = async (): Promise<readonly PoolInfo[]> => {
    const pools = await client.pools()
    return options.pools === null ? pools : pools.filter((one) => options.pools?.includes(one.name))
  }
  const mine = async (id: string): Promise<LeaseView> => {
    const view = await (client.known?.(id) ?? client.get(id))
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

  let pools: readonly PoolInfo[] = []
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
      description: `Lease a resource from this machine's shared pools instead of starting it yourself. Pools:\n${poolLines}\nIt answers once the resource is ready (or after waitMs with the lease as it stands: then call ${name("lease_wait")}). Asking again for the same pool and variant returns the lease you already hold, a database with its data as it was, also when your project changed since: it then says so. You are asked for a lease you do not seem to need, and it is taken back without an answer; release yours when done.`,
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
            description: "Hold it without being asked for it. Use only for long work that does not touch it for a while.",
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
        if (input.variant != null && typeof input.variant !== "string") throw new Error("expected a variant name")
        const waitMs = waitFor(input.waitMs, options.waitMs)
        if (input.keep !== undefined && typeof input.keep !== "boolean") throw new Error("keep must be true or false")
        let view = await client.ask({
          pool,
          variant: input.variant ?? null,
          envFile: envFile(input.envFile),
          holder: options.holder,
          ...(typeof input.keep === "boolean" ? { keep: input.keep } : {}),
        })
        if ((view.state === "queued" || view.state === "starting") && waitMs > 0)
          view = await client.wait(view.id, waitMs)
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
        const waitMs = waitFor(input.waitMs, options.waitMs)
        const view = await client.wait(id, waitMs)
        return { text: leaseText(view), data: view, isError: view.state === "failed" }
      },
    },
    {
      name: name("held"),
      description: "What you hold: each lease with its state, connection values and the time left until you are asked whether you still need it.",
      inputSchema: {
        type: "object",
        properties: options.admin ? { everyone: { type: "boolean" } } : {},
        additionalProperties: false,
      },
      call: async (input) => {
        const holder = options.admin && input.everyone === true ? undefined : options.holder.id
        const views = (await client.list(holder)).filter((view) => offered(view.pool))
        return {
          text:
            views.length === 0
              ? "You hold no leases."
              : views
                  .map((one) => {
                    const [first] = one.message.split("\n")
                    return `- ${first}${one.projectChanged ? "\n  " + projectChangedWords(one.id) : ""}`
                  })
                  .join("\n"),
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
        const view = await client.using(id)
        return { text: leaseText(view), data: view }
      },
    },
    {
      name: name("keep"),
      description: "Hold a lease without being asked whether you still need it (keep: true), or end that (keep: false).",
      inputSchema: {
        type: "object",
        properties: { lease: { type: "string" }, keep: { type: "boolean" } },
        required: ["lease", "keep"],
        additionalProperties: false,
      },
      call: async (input) => {
        const id = leaseArg(input)
        await mine(id)
        if (typeof input.keep !== "boolean") throw new Error("keep must be true or false")
        const view = await client.keep(id, input.keep)
        return { text: leaseText(view), data: view }
      },
    },
    {
      name: name("release"),
      description: "Give a lease back as soon as you are done with it (or every lease you hold, with all: true). This deletes a database and its data.",
      inputSchema: {
        type: "object",
        properties: { lease: { type: "string" }, all: { type: "boolean" } },
        additionalProperties: false,
      },
      call: async (input) => {
        if (input.all === true) {
          const held = (await client.list(options.holder.id)).filter((view) => offered(view.pool))
          const views = await Promise.all(held.map((view) => client.release(view.id, "released by its holder")))
          return { text: `Released ${views.length} lease(s).`, data: views }
        }
        const id = leaseArg(input)
        await mine(id)
        const view = await client.release(id, "released by its holder")
        return { text: view.message, data: view }
      },
    },
  ]
  if (options.admin) {
    const supervisor = client.supervisor
    if (!supervisor) throw new Error("This host controls administration of its own pools.")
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
        const reason =
          typeof input.reason === "string" ? input.reason : "released by " + (options.holder.label ?? options.holder.id)
        const view = await client.release(id, reason)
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
            const swept = await supervisor.sweep()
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
            const found = await supervisor.strays(typeof input.pool === "string" ? input.pool : undefined)
            return {
              text:
                found.length === 0
                  ? "No strays."
                  : `Found ${found.length}, ${found.reduce((sum, one) => sum + (one.memoryMb ?? 0), 0)} MB:\n${found.map((one) => `${one.pid} ${one.memoryMb === null ? "memory unknown" : `${one.memoryMb} MB`} ${one.command.slice(0, 160)}`).join("\n")}`,
              data: found,
            }
          },
        },
      )
  }

  const instructions =
    options.instructions ??
    `This machine lends shared resources (${poolNames.join(", ") || "none configured"}) through ${name("lease")}. Never start these yourself (no direct Chrome/Chromium launches, no database stacks of your own): lease one, use the connection values it gives you, and ${name("release")} it when done. Unused leases are reclaimed on their own, and leases end when you exit.`

  return { tools, instructions, offered }
}
