import { createHash } from "node:crypto"
import { resolve } from "node:path"
import type { Launch, Asked, Holder, LeaseEvent, LeaseState, LeaseView } from "../../contracts/leases.ts"
import type { Ports } from "../../system/ports.ts"
import type { Room } from "../../system/room.ts"
import type { Full } from "../../core/policy.ts"
import type { Pool, Variant } from "../config.ts"

export type Lease = {
  launch?: Launch
  readonly id: string
  readonly pool: string
  readonly variant: string
  readonly holder: Holder
  state: LeaseState
  reason: string | null
  instance: string | null
  readonly envFile: string | null
  keep: boolean
  readonly createdAt: number
  usedAt: number
  // When it asked to come back after it was stopped.
  waitsSince?: number
  readonly host?: string
  // Since when only the machine had no room for it.
  heldSince?: number
  endedAt: number | null
  asked: Asked | null
  sparedUntil: number
  // Its holder asked again after the project had changed.
  projectChanged?: true
  // When it was stopped, by the clock and by the time somebody watched since.
  stopped?: { readonly at: number; since: number }
  diskMb?: number
  // The process of its holder, told from a later one with the same id.
  process?: string
}

// When it began to wait for the start it waits for now.
export const askedAt = (lease: Lease): number => lease.waitsSince ?? lease.createdAt

export type InstanceState = "starting" | "ready" | "stopping" | "stopped" | "failed"

export type Instance = {
  readonly leaseId?: string
  readonly driver?: "chrome" | "supabase" | "server" | "host"
  readonly launch?: Launch
  checkout?: LeaseView["checkout"]
  cleanupAt?: number
  cleanupTries?: number
  // Why the last try to take it down failed.
  cleanupWhy?: string
  readonly id: string
  readonly pool: string
  readonly variant: string
  slot: number
  port: number
  readonly workdir: string
  // A stop-policy instance's workdir belongs to its lease and outlives it.
  readonly keepsDir: boolean
  pgid: number | null
  boot: string | null
  state: InstanceState
  reason: string | null
  outputs: Record<string, string>
  readonly startedAt: number
  emptySince: number | null
  activity: string | null
}

export type State = {
  limits?: Record<string, number>
  // From when on nothing more starts here, whatever its pool. None where the host does not say.
  full?: Full | null
  // When the timer last ticked. None in what versions before this field saved.
  beatAt?: number
  // When a host last named a holder of its own that it vouches for, by holder.
  named?: Record<string, number>
  // The latest stretches nobody watched, by when each ended.
  unseen?: { readonly until: number; readonly ms: number }[]
  leases: Record<string, Lease>
  instances: Record<string, Instance>
  seq: number
  events: LeaseEvent[]
}

export type Started =
  | {
      readonly kind: "started"
      readonly pgid: number | null
      readonly boot: string
      readonly outputs?: Record<string, string>
    }
  | { readonly kind: "failed"; readonly why: string; readonly preserve?: boolean }

export type Vars = Readonly<Record<string, string>>

export interface Runner extends Ports {
  now(): number
  bootId(): string
  holderAlive(pid: number): boolean
  // What tells each process from a later one with its id. Leaves out those that cannot be told.
  processes(pids: readonly number[]): Promise<ReadonlyMap<number, string>>
  freePort(): Promise<number>
  // Starts the variant and waits until its ready check passes, or fails.
  start(instance: Instance, variant: Variant, vars: Vars): Promise<Started>
  stop(instance: Instance, variant: Variant, vars: Vars, keep?: boolean): Promise<void>
  alive(instance: Instance): boolean
  // A fingerprint of current use: a change, or a number above 0, counts as use.
  activity(variant: Variant, vars: Vars, instance?: Instance): Promise<string | null>
  // What the instance really takes from the machine, or null when that cannot be read. Never a
  // number known to be too high: a cap stops the instance on it.
  memoryMb(instance: Instance): Promise<number | null>
  // How much the machine has to do, and what memory it has left.
  room(): Room
  // Instance ids carried by processes on this machine, with their process groups.
  marked(): Promise<ReadonlyMap<string, readonly number[]>>
  killGroups(pgids: readonly number[]): void
  shell(command: string): Promise<{ readonly ok: boolean; readonly out: string }>
  writeEnv(path: string, lease: string, values: Readonly<Record<string, string>>): Promise<string | null>
  clearEnv(path: string, lease: string): Promise<void>
  removeDir(path: string): Promise<void>
  // Fills a placeholder the config uses but leasehold does not define, like {chrome}.
  resolve(name: string): Promise<string | null>
}

export class LeaseError extends Error {}

const ACTIVE: readonly LeaseState[] = ["queued", "starting", "ready", "stopped"]
export const RUNNING: readonly InstanceState[] = ["starting", "ready", "stopping"]

const DAY = 24 * 3_600_000

// A host that runs names its holders all the time. One it does not name for this long, it forgot.
export const HOST_FORGOT_MS = 30 * DAY

// What ends a stopped lease, and with it its data, when its holder neither comes back nor ends.
export type Kept =
  // Its process or its host tells when the holder ends.
  | { readonly by: "holder" }
  // Nothing else would ever end it.
  | { readonly by: "nobody"; readonly until: number }

export const keptBy = (state: State, lease: Lease, pool: Pool): Kept => {
  if (lease.holder.pid !== null || state.named?.[lease.holder.id] !== undefined) return { by: "holder" }
  return { by: "nobody", until: (lease.stopped?.since ?? lease.usedAt) + Math.max(DAY, pool.idleMs * 2) }
}

export const isActive = (lease: Lease): boolean => ACTIVE.includes(lease.state)
export const isLive = (lease: Lease): boolean =>
  lease.state === "queued" || lease.state === "starting" || lease.state === "ready"

// A test daemon or a second account on the same machine must never reap our instances.
export const instancePrefix = (home: string, pool: string): string =>
  pool + "-" + createHash("sha256").update(resolve(home)).digest("hex").slice(0, 16)

export const emptyState = (): State => ({ leases: {}, instances: {}, seq: 0, events: [] })

export function varsOf(instance: Instance, lease: Lease | null): Record<string, string> {
  return {
    pool: instance.pool,
    variant: instance.variant,
    instance: instance.id,
    lease: lease?.id ?? instance.leaseId ?? instance.id,
    workspace: instance.launch?.workspace ?? instance.workdir,
    port: String(instance.port),
    slot: String(instance.slot),
    workdir: instance.workdir,
    home: process.env.HOME ?? "",
  }
}
