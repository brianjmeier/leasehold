import { hostname } from "node:os"
import type { Holder } from "../contracts/leases.ts"

export type McpOptions = {
  readonly holder: Holder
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
