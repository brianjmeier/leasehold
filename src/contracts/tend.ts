// Leasehold client for Tend’s scoped MCP session.
// No runtime dependencies. Only the host chooses the owner or toolkit.
export const LEASE_PATH = "/v1/mcp"
export const HEARTBEAT_MS = 10_000
export const SESSION_MS = 45_000

export type Pool = { name: string; variants: readonly string[] }
export type Opened = { pools: readonly Pool[] } & ({ attached: true } | { attached: false; ticket: string })
export type Operation =
  | { kind: "lease"; needs: string }
  | { kind: "held" | "using" | "release" }
  | { kind: "keep"; kept: boolean }

export type Request =
  | { action: "open"; workspace: string }
  | { action: "heartbeat" | "close" }
  | { action: "held" | "using" | "release"; pool: string }
  | { action: "lease"; pool: string; needs: string }
  | { action: "keep"; pool: string; kept: boolean }

export function operation(input: Record<string, unknown>, variants: readonly string[]): Operation | null {
  switch (input.action) {
    case "lease": {
      const needs = input.needs ?? variants[0]
      return typeof needs === "string" && variants.includes(needs) ? { kind: "lease", needs } : null
    }
    case "keep":
      return typeof input.kept === "boolean" ? { kind: "keep", kept: input.kept } : null
    case "held":
    case "using":
    case "release":
      return { kind: input.action }
    default:
      return null
  }
}

export type Held = {
  kind: "building" | "ready" | "failed" | "leaving" | "none" | "stopped"
  needs?: string
  spec?: { needs: string }
  why?: string
  waits?: { ahead: number } | null
  projectChanged?: boolean
  connect?: {
    url?: string
    cdpUrl?: string
    wsEndpoint?: string
    dbUrl?: string
    apiUrl?: string
    anonKey?: string
    serviceRoleKey?: string
  }
}

function record(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
}

export function readSession(input: unknown): Opened {
  if (
    !record(input) ||
    typeof input.attached !== "boolean" ||
    (!input.attached && (typeof input.ticket !== "string" || !input.ticket)) ||
    !Array.isArray(input.pools) ||
    !input.pools.every(
      (pool) =>
        record(pool) &&
        typeof pool.name === "string" &&
        Array.isArray(pool.variants) &&
        pool.variants.length > 0 &&
        pool.variants.every((name: unknown) => typeof name === "string" && name.length > 0),
    )
  ) {
    throw new Error("Tend did not return a valid Leasehold session")
  }
  return input as Opened
}

export function readLease(input: unknown): Held {
  const lease = record(input) && input.lease
  if (
    !record(lease) ||
    typeof lease.kind !== "string" ||
    !["ready", "building", "failed", "leaving", "none", "stopped"].includes(lease.kind) ||
    (lease.kind === "ready" && !record(lease.connect)) ||
    (lease.waits != null && (!record(lease.waits) || !Number.isInteger(lease.waits.ahead)))
  ) {
    throw new Error("Tend did not return a valid lease")
  }
  return lease as Held
}
