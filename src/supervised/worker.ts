import { existsSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { withCommands } from "./commands.ts"
import { loadConfig } from "../standalone/config.ts"
import { openPools, localService } from "../standalone/runtime.ts"
import type { Launch } from "../contracts/leases.ts"
import type { Full } from "../core/policy.ts"
import { serveTools } from "../mcp/server.ts"
import { leaseTools } from "../mcp/tools.ts"
import { defaultMcpOptions } from "../mcp/options.ts"

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const isFull = (value: unknown): value is Full =>
  object(value) &&
  [value.loadPerCore, value.memoryFreeMb].every((one) => typeof one === "number" && Number.isFinite(one) && one >= 0)

// Only the parent has this pipe. An ordinary stdio client cannot set host
// metadata. The parent selects the identity and supplies trusted settings.
// Resource names and tool arguments are the same as standalone MCP.
export async function runWorker(home: string) {
  // Never run the pre-driver preview's live stacks alongside fresh ones.
  // Its database contains host-owned process groups and Docker volumes.
  const legacy = join(home, "pools.sqlite")
  if (existsSync(legacy) && !existsSync(join(home, "state.json"))) {
    const db = new DatabaseSync(legacy, { readOnly: true })
    try {
      for (const row of db.prepare("SELECT body FROM pools").all()) {
        if (Object.keys(JSON.parse(String(row.body))).length)
          throw new Error(
            "This preview has saved resources. Release them with the earlier Tend build before upgrading.",
          )
      }
    } finally {
      db.close()
    }
  }
  const config = { ...withCommands(loadConfig(undefined, home), process.env.LEASEHOLD_HOST_ID ?? String(process.ppid)), home }
  const runtime = await openPools(config)
  const { engine } = runtime
  const defaults = { ...defaultMcpOptions({}), notify: false, waitMs: 0 }
  async function toolsFor(meta: unknown) {
    const host = object(meta) && object(meta["leasehold.dev/host"]) ? meta["leasehold.dev/host"] : {}
    const owner = typeof host.owner === "string" ? host.owner : defaults.holder.id
    const pool = typeof host.pool === "string" ? host.pool : undefined
    // The host says when a holder of its own has ended. A guest's leases end with the host's process.
    if (typeof host.owner === "string" && host.owner !== "board" && host.temporary !== true) engine.vouch(host.owner)
    if (pool && typeof host.limit === "number") engine.limit(pool, host.limit)
    if (host.full === null || isFull(host.full)) engine.full(host.full)
    const launch =
      object(host.launch) && typeof host.launch.workspace === "string" ? (host.launch as Launch) : undefined
    const service = localService(engine, launch, pool)
    const holder = { id: owner, pid: host.temporary === true ? process.ppid : null, label: null }
    const { tools } = await leaseTools(service, { ...defaults, holder, pools: pool ? [pool] : null })
    if (host.summary === true) {
      const latest = new Map<string, ReturnType<typeof engine.list>[number]>()
      for (const row of engine.list({ pool, all: true })) {
        if (owner === "board" || owner === row.holder.id) latest.set(row.holder.id, row)
      }
      // The board receives a redacted inventory, never credentials or environment values.
      return tools
        .filter((tool) => tool.name === "held")
        .map((tool) => ({
          ...tool,
          call: async () => ({
            text: "Pool inventory",
            data: [...latest.values()]
              .filter((row) => row.state !== "released")
              .map(({ id, holder, state, variant, keep, position, port, label, stoppedForMs, diskMb }) => ({
                id,
                owner: holder.id,
                state,
                variant,
                keep,
                position,
                port,
                label: label ?? null,
                stoppedForMs: stoppedForMs ?? null,
                diskMb: diskMb ?? null,
              })),
          }),
        }))
    }
    return tools
  }
  try {
    const tools = await toolsFor(null)
    await serveTools(
      tools,
      "Request a resource with lease. Reuse its connection and release it when finished.",
      undefined,
      undefined,
      toolsFor,
    )
  } finally {
    await runtime.close()
  }
}
