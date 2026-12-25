import { createHash } from "node:crypto"
import { resolve } from "node:path"
import type { Launch, Asked, Holder, LeaseEvent, LeaseState, LeaseView } from "../../contracts/leases.ts"
import type { Ports } from "../../system/ports.ts"
import type { Pool, Variant } from "../config.ts"

export type Lease = {
  readonly launch?: Launch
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
  endedAt: number | null
  asked: Asked | null
  sparedUntil: number
  // Its holder asked again after the project had changed.
  projectChanged?: true
}

export type InstanceState = "starting" | "ready" | "stopping" | "stopped" | "failed"

export type Instance = {
  readonly leaseId?: string
  readonly driver?: "chrome" | "supabase" | "server"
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
  // When the timer last ticked. None in what versions before this field saved.
  beatAt?: number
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

// How long a lease that was stopped keeps its data for a holder who does not come back.
export const stoppedKeptMs = (pool: Pool): number => Math.max(DAY, pool.idleMs * 2)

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
