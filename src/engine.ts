// The pool: who holds what, what runs, what waits, and when each goes away.
// Everything outside this file (processes, the clock, the disk) comes in through Runner.
import { availableSlots, hasCapacity, idleAction, leastRecentlyUsed, sighted } from "./policy.ts"
import { createHash, randomBytes } from "node:crypto"
import { join, resolve } from "node:path"

import { fill, type Config, type Pool, type Variant } from "./config.ts"

export type Holder = { readonly id: string; readonly pid: number | null; readonly label: string | null }

// stopped: idle under idlePolicy "stop": nothing runs, but the lease and its workdir stay.
export type LeaseState = "queued" | "starting" | "ready" | "stopped" | "released" | "failed"

export type Asked = { readonly at: number; readonly for: string }

export type Lease = {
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
}

export type InstanceState = "starting" | "ready" | "stopping" | "stopped" | "failed"

export type Instance = {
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

export type EventKind =
  "queued" | "starting" | "ready" | "failed" | "stopped" | "released" | "reaped" | "killed" | "asked"

export type LeaseEvent = {
  readonly pool: string
  readonly seq: number
  readonly at: number
  readonly lease: string
  readonly holder: string
  readonly kind: EventKind
  readonly message: string
}

export type State = {
  leases: Record<string, Lease>
  instances: Record<string, Instance>
  seq: number
  events: LeaseEvent[]
}

export type Started =
  | { readonly kind: "started"; readonly pgid: number; readonly boot: string }
  | { readonly kind: "failed"; readonly why: string }

export type Vars = Readonly<Record<string, string>>

export interface Runner {
  now(): number
  bootId(): string
  holderAlive(pid: number): boolean
  portFree(port: number): Promise<boolean>
  freePort(): Promise<number>
  // Starts the variant and waits until its ready check passes, or fails.
  start(instance: Instance, variant: Variant, vars: Vars): Promise<Started>
  stop(instance: Instance, variant: Variant, vars: Vars): Promise<void>
  alive(instance: Instance): boolean
  // A fingerprint of current use: a change, or a number above 0, counts as use.
  activity(variant: Variant, vars: Vars): Promise<string | null>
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

export type LeaseAsk = {
  readonly pool: string
  readonly variant?: string | null
  readonly holder: Holder
  readonly envFile?: string | null
  readonly keep?: boolean
}

export type LeaseView = {
  readonly id: string
  readonly pool: string
  readonly variant: string
  readonly state: LeaseState
  readonly holder: Holder
  readonly reason: string | null
  readonly outputs: Readonly<Record<string, string>> | null
  readonly port: number | null
  readonly envFile: string | null
  readonly keep: boolean
  readonly position: number | null
  readonly idleLeftMs: number | null
  readonly asked: Asked | null
  readonly message: string
}

export class LeaseError extends Error {}

const MAX_EVENTS = 1_000
const DAY = 24 * 3_600_000
const ACTIVE: readonly LeaseState[] = ["queued", "starting", "ready", "stopped"]
const RUNNING: readonly InstanceState[] = ["starting", "ready", "stopping"]

export const isActive = (lease: Lease): boolean => ACTIVE.includes(lease.state)
const isLive = (lease: Lease): boolean =>
  lease.state === "queued" || lease.state === "starting" || lease.state === "ready"

// A test daemon or a second account on the same machine must never reap our instances.
export const instancePrefix = (home: string, pool: string): string =>
  pool + "-" + createHash("sha256").update(resolve(home)).digest("hex").slice(0, 16)

const mint = (prefix: string): string => `${prefix}-${randomBytes(4).toString("hex")}`

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g

export const duration = (ms: number): string => {
  if (ms >= 3_600_000) return `${Math.round(ms / 360_000) / 10} h`
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`
  return `${Math.max(1, Math.round(ms / 1000))} s`
}

export const emptyState = (): State => ({ leases: {}, instances: {}, seq: 0, events: [] })

export type PoolView = {
  readonly name: string
  readonly description: string
  readonly mode: string
  readonly idlePolicy: string
  readonly variants: readonly string[]
  readonly defaultVariant: string
  readonly running: number
  readonly maxRunning: number
  readonly waiting: number
  readonly idleMs: number
}

export class Engine {
  private readonly waiters = new Set<() => void>()
  private unknownSince: Readonly<Record<string, number>> = {}
  private lastSweep = 0
  private ticking = false

  readonly config: Config
  readonly state: State
  private readonly runner: Runner
  private readonly save: (state: State) => void

  constructor(config: Config, state: State, runner: Runner, save: (state: State) => void) {
    this.config = config
    this.state = state
    this.runner = runner
    this.save = save
    for (const lease of Object.values(state.leases)) {
      lease.asked ??= null
      lease.sparedUntil ??= 0
    }
  }

  // ---- reading -------------------------------------------------------------

  pool(name: string): Pool {
    const pool = this.config.pools[name]
    if (!Object.hasOwn(this.config.pools, name) || pool === undefined)
      throw new LeaseError(`no pool named ${name}; pools here: ${Object.keys(this.config.pools).join(", ") || "none"}`)
    return pool
  }

  lease(id: string): Lease {
    const lease = this.state.leases[id]
    if (!Object.hasOwn(this.state.leases, id) || lease === undefined) throw new LeaseError(`no lease ${id}`)
    return lease
  }

  instanceOf(lease: Lease): Instance | null {
    return lease.instance === null ? null : (this.state.instances[lease.instance] ?? null)
  }

  private varsOf(instance: Instance, lease: Lease | null): Record<string, string> {
    return {
      pool: instance.pool,
      variant: instance.variant,
      instance: instance.id,
      lease: lease?.id ?? instance.id,
      port: String(instance.port),
      slot: String(instance.slot),
      workdir: instance.workdir,
      home: process.env.HOME ?? "",
    }
  }

  view(lease: Lease): LeaseView {
    const pool = this.config.pools[lease.pool]
    const instance = this.instanceOf(lease)
    const now = this.runner.now()
    const position =
      lease.state === "queued" ? this.queue(lease.pool).findIndex((one) => one.id === lease.id) + 1 : null
    const idleLeftMs =
      lease.state === "ready" && !lease.keep && pool !== undefined
        ? Math.max(0, lease.usedAt + pool.idleMs - now)
        : null
    const outputs = lease.state === "ready" && instance !== null ? instance.outputs : null
    return {
      id: lease.id,
      pool: lease.pool,
      variant: lease.variant,
      state: lease.state,
      holder: lease.holder,
      reason: lease.reason,
      outputs,
      port: lease.state === "ready" ? (instance?.port ?? null) : null,
      envFile: lease.envFile,
      keep: lease.keep,
      position,
      idleLeftMs,
      asked: lease.asked,
      message: this.messageOf(lease, instance, position, idleLeftMs),
    }
  }

  private messageOf(
    lease: Lease,
    instance: Instance | null,
    position: number | null,
    idleLeftMs: number | null,
  ): string {
    const what = `${lease.variant} ${lease.pool}`
    const pool = this.config.pools[lease.pool]
    if (lease.state === "queued") {
      const most = pool?.maxRunning ?? 0
      return `Lease ${lease.id}: your ${what} waits for room (${this.running(lease.pool)} of ${most} running, you are number ${position} in line). You will be told when it is ready; do not start one yourself.`
    }
    if (lease.state === "starting")
      return `Lease ${lease.id}: your ${what} is starting. You will be told when it is ready; wait for it rather than starting one yourself.`
    if (lease.state === "failed")
      return `Lease ${lease.id}: your ${what} failed: ${lease.reason ?? "no reason given"}. Ask again for a new one; do not start one yourself.`
    if (lease.state === "released")
      return `Lease ${lease.id}: your ${what} was released${lease.reason === null ? "" : ` (${lease.reason})`}. Ask again if you still need one.`
    if (lease.state === "stopped")
      return `Lease ${lease.id}: your ${what} was stopped${lease.reason === null ? "" : ` (${lease.reason})`}; its data is kept. Say you are using it (or ask again) to bring it back, and release it when you no longer need it.`
    if (instance === null || pool === undefined) return `Lease ${lease.id} is ready.`
    const variant = pool.variants[lease.variant]
    const vars = { ...this.varsOf(instance, lease), ...instance.outputs }
    const head =
      variant?.readyMessage != null
        ? fill(variant.readyMessage, vars)
        : `Your ${what} (lease ${lease.id}) is ready.\n${Object.entries(instance.outputs)
            .map(([k, v]) => `${k}=${v}`)
            .join("\n")}`
    const env =
      lease.envFile === null
        ? ""
        : `\n${lease.envFile} now holds these values between leasehold markers; they are taken out again when the lease ends.`
    const idle =
      idleLeftMs === null
        ? ""
        : `\nUnused for ${duration(pool.idleMs)} it is ${pool.idlePolicy === "stop" ? "stopped (data kept)" : "released"} on its own.`
    const asked =
      lease.asked === null
        ? ""
        : `\nSomeone is waiting for a ${lease.pool}: if you still need this one, say you are using it; otherwise release it now.`
    return `${head}${env}${idle}${asked}`
  }

  list(
    filter: { readonly holder?: string | null; readonly pool?: string | null; readonly all?: boolean } = {},
  ): LeaseView[] {
    return Object.values(this.state.leases)
      .filter(
        (one) =>
          (filter.all === true || isActive(one)) &&
          (filter.holder == null || one.holder.id === filter.holder) &&
          (filter.pool == null || one.pool === filter.pool),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((one) => this.view(one))
  }

  pools(): readonly PoolView[] {
    return Object.values(this.config.pools).map((pool) => ({
      name: pool.name,
      description: pool.description,
      mode: pool.mode,
      idlePolicy: pool.idlePolicy,
      variants: Object.keys(pool.variants),
      defaultVariant: pool.defaultVariant,
      running: this.running(pool.name),
      maxRunning: pool.maxRunning,
      waiting: this.queue(pool.name).length,
      idleMs: pool.idleMs,
    }))
  }

  private running(pool: string): number {
    return Object.values(this.state.instances).filter((one) => one.pool === pool && RUNNING.includes(one.state)).length
  }

  private queue(pool: string): Lease[] {
    return Object.values(this.state.leases)
      .filter((one) => one.pool === pool && one.state === "queued")
      .sort((a, b) => a.createdAt - b.createdAt) // stable: same-millisecond asks keep their order
  }

  private leasesOn(instance: Instance): Lease[] {
    return Object.values(this.state.leases).filter((one) => one.instance === instance.id && isLive(one))
  }

  // ---- events and waiting --------------------------------------------------

  private emit(lease: Lease, kind: EventKind): void {
    this.state.seq += 1
    this.state.events.push({
      pool: lease.pool,
      seq: this.state.seq,
      at: this.runner.now(),
      lease: lease.id,
      holder: lease.holder.id,
      kind,
      message: this.view(lease).message,
    })
    if (this.state.events.length > MAX_EVENTS) this.state.events.splice(0, this.state.events.length - MAX_EVENTS)
  }

  private changed(): void {
    this.save(this.state)
    for (const wake of [...this.waiters]) wake()
  }

  private waitChange(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.waiters.delete(done)
        signal?.removeEventListener("abort", done)
        resolve()
      }
      const timer = setTimeout(done, timeoutMs)
      this.waiters.add(done)
      signal?.addEventListener("abort", done)
    })
  }

  async waitSettled(id: string, timeoutMs: number, signal?: AbortSignal): Promise<LeaseView> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const lease = this.lease(id)
      if (lease.state !== "queued" && lease.state !== "starting") return this.view(lease)
      const left = deadline - Date.now()
      if (left <= 0 || signal?.aborted === true) return this.view(lease)
      await this.waitChange(left, signal)
    }
  }

  async eventsSince(
    since: number,
    holder: string | null,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ readonly seq: number; readonly events: readonly LeaseEvent[] }> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const events = this.state.events.filter((one) => one.seq > since && (holder === null || one.holder === holder))
      const left = deadline - Date.now()
      if (events.length > 0 || left <= 0 || signal?.aborted === true) return { seq: this.state.seq, events }
      await this.waitChange(left, signal)
    }
  }

  // ---- asking and giving back ----------------------------------------------

  ask(ask: LeaseAsk): LeaseView {
    const pool = this.pool(ask.pool)
    const variant = ask.variant ?? pool.defaultVariant
    if (!Object.hasOwn(pool.variants, variant))
      throw new LeaseError(
        `pool ${pool.name} has no variant ${variant}; it has ${Object.keys(pool.variants).join(", ")}`,
      )
    if (ask.holder.id.trim() === "") throw new LeaseError("a lease needs a holder id")
    const held = Object.values(this.state.leases).find(
      (one) => isActive(one) && one.holder.id === ask.holder.id && one.pool === pool.name && one.variant === variant,
    )
    if (held !== undefined) {
      if (ask.envFile != null && held.envFile !== ask.envFile)
        throw new LeaseError("release the current lease before choosing another env file")
      if (ask.keep !== undefined) held.keep = ask.keep
      return this.using(held.id)
    }
    const now = this.runner.now()
    const lease: Lease = {
      id: mint("l"),
      pool: pool.name,
      variant,
      holder: ask.holder,
      state: "queued",
      reason: null,
      instance: null,
      envFile: ask.envFile ?? null,
      keep: ask.keep ?? false,
      createdAt: now,
      usedAt: now,
      endedAt: null,
      asked: null,
      sparedUntil: 0,
    }
    this.state.leases[lease.id] = lease
    this.admit(pool)
    if (lease.state === "queued") this.emit(lease, "queued")
    this.changed()
    return this.view(lease)
  }

  // The holder says it still uses its lease: it counts as use, answers a contention ask,
  // and brings a stopped lease back.
  using(id: string): LeaseView {
    const lease = this.lease(id)
    if (!isActive(lease)) return this.view(lease)
    const now = this.runner.now()
    lease.usedAt = now
    if (lease.asked !== null) {
      lease.asked = null
      const contention = this.config.pools[lease.pool]?.contention
      if (contention != null) lease.sparedUntil = now + contention.spareMs
    }
    if (lease.state === "stopped") {
      lease.state = "queued"
      lease.reason = null
      lease.instance = null
      this.admit(this.pool(lease.pool))
      if (lease.state === "queued") this.emit(lease, "queued")
    }
    this.changed()
    return this.view(lease)
  }

  keep(id: string, keep: boolean): LeaseView {
    const lease = this.lease(id)
    if (isActive(lease)) {
      if (keep) lease.asked = null
      lease.keep = keep
      lease.usedAt = this.runner.now()
      this.changed()
    }
    return this.view(lease)
  }

  release(id: string, reason: string | null = null): LeaseView {
    const lease = this.lease(id)
    if (!isActive(lease)) return this.view(lease)
    this.end(lease, "released", reason, "released")
    this.settleInstances()
    this.admitAll()
    this.changed()
    return this.view(lease)
  }

  releaseHolder(holder: string, reason: string | null): readonly LeaseView[] {
    const mine = Object.values(this.state.leases).filter((one) => isActive(one) && one.holder.id === holder)
    for (const lease of mine) this.end(lease, "released", reason, "released")
    this.settleInstances()
    this.admitAll()
    this.changed()
    return mine.map((one) => this.view(one))
  }

  private end(lease: Lease, state: "released" | "failed" | "stopped", reason: string | null, kind: EventKind): void {
    const instance = this.instanceOf(lease)
    lease.state = state
    lease.reason = reason
    lease.asked = null
    if (state !== "stopped") lease.endedAt = this.runner.now()
    if (lease.envFile !== null) void this.runner.clearEnv(lease.envFile, lease.id)
    // A running writer must exit before its data directory can be removed.
    if (state !== "stopped" && this.keepsDir(lease) && (instance === null || instance.state === "stopped")) {
      void this.runner.removeDir(this.leaseDir(lease))
    }
    this.emit(lease, kind)
  }

  private keepsDir(lease: Lease): boolean {
    const pool = this.config.pools[lease.pool]
    return pool !== undefined && pool.idlePolicy === "stop" && pool.mode === "dedicated"
  }

  private leaseDir(lease: Lease): string {
    return join(this.config.home, "leases", lease.id)
  }

  // ---- starting ------------------------------------------------------------

  private admitAll(): void {
    for (const pool of Object.values(this.config.pools)) this.admit(pool)
  }

  private admit(pool: Pool): void {
    for (const lease of this.queue(pool.name)) {
      if (pool.mode === "shared") {
        const live = Object.values(this.state.instances).find(
          (one) =>
            one.pool === pool.name &&
            one.variant === lease.variant &&
            (one.state === "starting" || one.state === "ready"),
        )
        if (live !== undefined) {
          this.attach(lease, live)
          continue
        }
      }
      if (
        this.keepsDir(lease) &&
        Object.values(this.state.instances).some(
          (one) => one.workdir === this.leaseDir(lease) && one.state === "stopping",
        )
      )
        return
      if (!hasCapacity(this.running(pool.name), 0, pool.maxRunning)) return
      const slot = this.freeSlots(pool)[0]
      if (slot === undefined) return
      this.launch(pool, lease, slot)
    }
  }

  private attach(lease: Lease, instance: Instance): void {
    lease.instance = instance.id
    instance.emptySince = null
    lease.state = instance.state === "ready" ? "ready" : "starting"
    if (lease.state === "ready") {
      lease.usedAt = this.runner.now()
      this.publish(lease, instance)
    } else this.emit(lease, "starting")
  }

  private publish(lease: Lease, instance: Instance): void {
    if (lease.envFile === null) {
      this.emit(lease, "ready")
      return
    }
    lease.state = "starting"
    void this.runner
      .writeEnv(lease.envFile, lease.id, instance.outputs)
      .catch((e: Error) => e.message)
      .then((error) => {
        if (lease.state !== "starting" || lease.instance !== instance.id) return
        if (error !== null) {
          this.end(lease, "failed", "cannot update env file: " + error, "failed")
          this.settleInstances()
        } else {
          lease.state = "ready"
          this.emit(lease, "ready")
        }
        this.changed()
      })
  }

  private freeSlots(pool: Pool, besides: Instance | null = null): number[] {
    const taken = new Set(
      Object.values(this.state.instances)
        .filter((one) => one !== besides && one.pool === pool.name && RUNNING.includes(one.state))
        .map((one) => one.slot),
    )
    return availableSlots(pool.slots, taken)
  }

  private portOf(pool: Pool, slot: number): number {
    return pool.basePort === 0 ? 0 : pool.basePort + slot * pool.portStride
  }

  private launch(pool: Pool, lease: Lease, slot: number): void {
    const id = mint(instancePrefix(this.config.home, pool.name))
    const keepsDir = this.keepsDir(lease)
    const instance: Instance = {
      id,
      pool: pool.name,
      variant: lease.variant,
      slot,
      port: this.portOf(pool, slot),
      workdir: keepsDir ? this.leaseDir(lease) : join(this.config.home, "instances", id),
      keepsDir,
      pgid: null,
      boot: null,
      state: "starting",
      reason: null,
      outputs: {},
      startedAt: this.runner.now(),
      emptySince: null,
      activity: null,
    }
    this.state.instances[id] = instance
    this.attach(lease, instance)
    void this.bringUp(pool, instance)
  }

  // Finds a port nothing else answers on: a slot whose port is taken by something
  // leasehold did not start is skipped, as Tend's port-busy answer did.
  private async placed(pool: Pool, instance: Instance): Promise<string | null> {
    if (pool.basePort === 0) {
      instance.port = await this.runner.freePort()
      return null
    }
    const tried: number[] = []
    for (const slot of [instance.slot, ...this.freeSlots(pool, instance).filter((one) => one !== instance.slot)]) {
      const port = this.portOf(pool, slot)
      if ((await this.runner.portFree(port)) && this.freeSlots(pool, instance).includes(slot)) {
        instance.slot = slot
        instance.port = port
        return null
      }
      tried.push(port)
    }
    return `every free port of the ${pool.name} pool (${tried.join(", ")}) is taken by something leasehold did not start`
  }

  private async bringUp(pool: Pool, instance: Instance): Promise<void> {
    const variant = pool.variants[instance.variant] as Variant
    let started: Started
    try {
      const busy = await this.placed(pool, instance)
      if (busy !== null) return this.started(pool, instance, { kind: "failed", why: busy })
      const vars: Record<string, string> = this.varsOf(instance, null)
      const asked = new Set(
        [...variant.start, ...Object.values(variant.env)].flatMap((arg) =>
          [...arg.matchAll(PLACEHOLDER)].map((m) => m[1] as string),
        ),
      )
      for (const name of asked) {
        if (name in vars) continue
        const found = await this.runner.resolve(name)
        if (found !== null) vars[name] = found
      }
      const missing = [...asked].filter((name) => !(name in vars))
      started =
        missing.length > 0
          ? {
              kind: "failed",
              why: `nothing on this machine fills {${missing.join("}, {")}} in ${pool.name}.${instance.variant}${missing.includes("chrome") ? ": no Chrome or Chromium was found; set LEASEHOLD_CHROME to its path" : ""}`,
            }
          : await this.runner.start(instance, variant, vars)
    } catch (error) {
      started = { kind: "failed", why: (error as Error).message }
    }
    this.started(pool, instance, started)
  }

  private started(pool: Pool, instance: Instance, started: Started): void {
    const variant = pool.variants[instance.variant] as Variant
    if (instance.state !== "starting") {
      // Everyone let go while it started: make sure nothing is left.
      if (started.kind === "started") instance.pgid = started.pgid
      void this.takeDown(instance, variant)
      return
    }
    const leases = this.leasesOn(instance)
    if (started.kind === "failed") {
      instance.state = "failed"
      instance.reason = started.why
      for (const lease of leases) this.end(lease, "failed", started.why, "failed")
      void this.runner.removeDir(instance.workdir)
    } else {
      instance.pgid = started.pgid
      instance.boot = started.boot
      instance.state = "ready"
      const vars = this.varsOf(instance, null)
      instance.outputs = Object.fromEntries(Object.entries(variant.outputs).map(([k, v]) => [k, fill(v, vars)]))
      const now = this.runner.now()
      for (const lease of leases) {
        lease.state = "ready"
        lease.usedAt = now
        this.publish(lease, instance)
      }
    }
    this.settleInstances()
    this.admitAll()
    this.changed()
  }

  // ---- taking down ---------------------------------------------------------

  private settleInstances(): void {
    const now = this.runner.now()
    for (const instance of Object.values(this.state.instances)) {
      if (instance.state !== "ready" && instance.state !== "starting") continue
      if (this.leasesOn(instance).length > 0) {
        instance.emptySince = null
        continue
      }
      const pool = this.config.pools[instance.pool]
      instance.emptySince ??= now
      if (
        pool !== undefined &&
        pool.mode === "shared" &&
        instance.state === "ready" &&
        now - instance.emptySince < pool.lingerMs
      )
        continue
      if (instance.state === "starting") {
        // bringUp sees this when it returns and takes down whatever it started.
        instance.state = "stopping"
        instance.reason = "nobody holds it any more"
        continue
      }
      void this.takeDown(instance, pool?.variants[instance.variant] ?? null)
    }
  }

  private async takeDown(
    instance: Instance,
    variant: Variant | null,
    reason = "nobody holds it any more",
  ): Promise<void> {
    if (instance.state === "ready") {
      instance.state = "stopping"
      instance.reason = reason
    }
    try {
      if (variant !== null) await this.runner.stop(instance, variant, this.varsOf(instance, null))
      else if (instance.pgid !== null) this.runner.killGroups([instance.pgid])
      const owner = Object.values(this.state.leases).find((one) => this.leaseDir(one) === instance.workdir)
      const dirKept = instance.keepsDir && owner !== undefined && isActive(owner)
      if (!dirKept) await this.runner.removeDir(instance.workdir)
    } finally {
      if (instance.state === "stopping" || instance.state === "failed")
        instance.state = instance.state === "failed" ? "failed" : "stopped"
      instance.pgid = null
      this.prune()
      this.admitAll()
      this.changed()
    }
  }

  private prune(): void {
    const now = this.runner.now()
    for (const [id, lease] of Object.entries(this.state.leases))
      if (!isActive(lease) && lease.endedAt !== null && now - lease.endedAt > DAY) delete this.state.leases[id]
    for (const [id, instance] of Object.entries(this.state.instances)) {
      if (RUNNING.includes(instance.state) || instance.pgid !== null) continue
      if (!Object.values(this.state.leases).some((one) => one.instance === id)) delete this.state.instances[id]
    }
  }

  private lost(instance: Instance, why: string, kind: EventKind = "failed"): void {
    instance.state = "failed"
    instance.reason = why
    for (const lease of this.leasesOn(instance)) this.end(lease, "failed", why, kind)
  }

  // ---- the beat ------------------------------------------------------------

  // Brings state left by a previous daemon in line with what still runs.
  recover(marked: ReadonlyMap<string, readonly number[]>): void {
    const boot = this.runner.bootId()
    for (const instance of Object.values(this.state.instances)) {
      // Process group IDs can be recycled even during one boot. Verify an inherited
      // marker before adopting a group or sending it any signal from saved state.
      const groups = marked.get(instance.id) ?? []
      const owned = instance.boot === boot && instance.pgid !== null && groups.includes(instance.pgid)
      if (instance.state === "starting") {
        if (groups.length) this.runner.killGroups(groups)
        instance.state = "failed"
        instance.reason = "leasehold restarted while it was starting"
        instance.pgid = null
        for (const lease of this.leasesOn(instance)) {
          lease.state = "queued"
          lease.instance = null
        }
      } else if (instance.state === "stopping") {
        if (owned) this.runner.killGroups(groups)
        instance.state = "stopped"
        instance.pgid = null
      } else if (instance.state === "ready" && (!owned || !this.runner.alive(instance))) {
        this.lost(
          instance,
          instance.boot !== boot
            ? "the machine restarted"
            : "the original process group could not be verified after restart",
        )
        instance.pgid = null
      }
    }
    for (const lease of Object.values(this.state.leases)) {
      const instance = this.instanceOf(lease)
      if (lease.state === "starting" && instance?.state === "ready") this.publish(lease, instance)
    }
    this.prune()
    this.admitAll()
    this.changed()
  }

  async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      await this.beat()
    } finally {
      this.ticking = false
    }
  }

  private async beat(): Promise<void> {
    const now = this.runner.now()
    for (const instance of Object.values(this.state.instances)) {
      if (instance.state !== "ready") continue
      const pool = this.config.pools[instance.pool]
      const variant = pool?.variants[instance.variant]
      if (pool === undefined || variant === undefined) {
        this.lost(instance, "its pool is no longer in the config", "killed")
        void this.takeDown(instance, null)
        continue
      }
      if (!this.runner.alive(instance)) {
        this.lost(instance, "it exited on its own")
        void this.takeDown(instance, variant)
        continue
      }
      if (pool.maxMemoryMb !== null) {
        const used = await this.runner.memoryMb(instance)
        if (instance.state !== "ready") continue
        if (used !== null && used > pool.maxMemoryMb) {
          this.lost(
            instance,
            `it used ${Math.round(used)} MB, over the ${pool.name} pool's ${pool.maxMemoryMb} MB cap, so it was stopped to protect the machine`,
            "killed",
          )
          void this.takeDown(instance, variant)
          continue
        }
      }
      if (variant.activity !== null) {
        const seen = await this.runner
          .activity(variant, { ...this.varsOf(instance, null), ...instance.outputs })
          .catch(() => null)
        if (seen !== null) {
          const counted = /^\d+$/.test(seen)
            ? Number(seen) > 0
            : instance.activity !== null && seen !== instance.activity
          if (counted)
            for (const lease of this.leasesOn(instance)) {
              lease.usedAt = Math.max(now, lease.usedAt)
              lease.asked = null
            }
          instance.activity = seen
        }
      }
    }
    for (const lease of Object.values(this.state.leases)) {
      if (!isActive(lease)) continue
      const pool = this.config.pools[lease.pool]
      if (lease.holder.pid !== null && !this.runner.holderAlive(lease.holder.pid))
        this.end(lease, "released", `its holder (pid ${lease.holder.pid}) exited`, "reaped")
      else if (pool === undefined) this.end(lease, "failed", "its pool is no longer in the config", "failed")
      else if (
        lease.state === "ready" &&
        idleAction(pool.idlePolicy, lease.keep, now - lease.usedAt, pool.idleMs) !== null
      ) {
        const why = `unused for ${duration(now - lease.usedAt)}`
        if (this.keepsDir(lease)) this.end(lease, "stopped", why, "stopped")
        else this.end(lease, "released", why, "reaped")
      } else if (lease.state === "stopped" && now - lease.usedAt >= Math.max(DAY, pool.idleMs * 2))
        this.end(lease, "released", `stopped and unused for ${duration(now - lease.usedAt)}`, "reaped")
    }
    this.contend(now)
    this.settleInstances()
    this.admitAll()
    if (now - this.lastSweep >= this.config.sweepEveryMs) {
      this.lastSweep = now
      await this.sweep()
    }
    this.changed()
  }

  // A full pool with someone waiting asks one holder at a time whether it still needs its
  // instance, least recently used first; one that does not answer is released or spared.
  private contend(now: number): void {
    for (const pool of Object.values(this.config.pools)) {
      const contention = pool.contention
      if (contention === null) continue
      const waiter = this.queue(pool.name)[0]
      const ready = Object.values(this.state.leases).filter((one) => one.pool === pool.name && one.state === "ready")
      for (const one of ready) if (one.asked?.for !== waiter?.id) one.asked = null
      const open = ready.filter((one) => one.asked !== null)
      if (waiter === undefined || this.running(pool.name) < pool.maxRunning) {
        for (const one of open) one.asked = null
        continue
      }
      const late = open.find((one) => now - (one.asked as Asked).at >= contention.answerWithinMs)
      if (late !== undefined) {
        if (contention.unanswered === "release") {
          const why = `${waiter.holder.label ?? waiter.holder.id} was waiting and it did not answer within ${duration(contention.answerWithinMs)}`
          if (this.keepsDir(late)) this.end(late, "stopped", why, "stopped")
          else this.end(late, "released", why, "reaped")
        } else {
          late.asked = null
          late.sparedUntil = now + contention.spareMs
        }
        continue
      }
      if (open.length > 0) continue
      const candidate = leastRecentlyUsed(
        ready.filter(
          (one) =>
            !one.keep &&
            one.sparedUntil <= now &&
            now - one.usedAt >= contention.askAfterMs &&
            one.holder.id !== waiter.holder.id,
        ),
        (one) => one.usedAt,
        (one) => one.id,
      )
      if (candidate === null) continue
      candidate.asked = { at: now, for: waiter.id }
      this.emit(candidate, "asked")
    }
  }

  // Kills what carries a leasehold mark but belongs to no instance this daemon knows of.
  async sweep(): Promise<readonly string[]> {
    const now = this.runner.now()
    const marked = await this.runner.marked()
    const removals = new Map<string, string>()
    const groups = new Map<string, readonly number[]>()
    for (const pool of Object.values(this.config.pools)) {
      const prefix = instancePrefix(this.config.home, pool.name) + "-"
      const ours = (id: string) => id.startsWith(prefix) && /^[0-9a-f]{8}$/.test(id.slice(prefix.length))
      for (const [id, pgids] of marked) if (ours(id)) groups.set(id, pgids)
      if (pool.sweep === null) continue
      const listed = await this.runner.shell(pool.sweep.list)
      if (!listed.ok) continue
      for (const id of listed.out.split(/\s+/).filter(ours)) {
        removals.set(id, fill(pool.sweep.remove, { instance: id, pool: pool.name }))
      }
    }
    // Take the ownership snapshot after the potentially slow process and container probes.
    const known = new Set(
      Object.values(this.state.instances)
        .filter((one) => RUNNING.includes(one.state) || one.pgid !== null)
        .map((one) => one.id),
    )
    const seen = sighted(
      [...groups.keys(), ...removals.keys()],
      known,
      this.unknownSince,
      now,
      this.config.sweepGraceMs,
    )
    this.unknownSince = seen.unnamed
    const swept: string[] = []
    for (const id of seen.due) {
      const pgids = groups.get(id)
      if (pgids) this.runner.killGroups(pgids)
      const command = removals.get(id)
      if (command && !(await this.runner.shell(command)).ok) continue
      swept.push(id)
    }
    return swept
  }
}

// Tells whether a shell command should be refused, and what to say instead.
export const guardCommand = (
  config: Config,
  command: string,
): { readonly pool: string; readonly say: string } | null => {
  if (/^\s*(?:[^\s;&|]+\/)?leasehold\s+[^;&|\n`$()]*$/.test(command)) return null
  for (const pool of Object.values(config.pools)) {
    if (pool.guard === null) continue
    if (pool.guard.patterns.some((pattern) => new RegExp(pattern).test(command)))
      return { pool: pool.name, say: fill(pool.guard.say, { pool: pool.name }) }
  }
  return null
}
