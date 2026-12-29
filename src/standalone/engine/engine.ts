import { isMissing, stopStack, clientSilentFor, checkStack, diskMb } from "../../drivers/supabase/index.ts"
import { chromeSocket, digestOf } from "../../drivers/index.ts"
import { placement } from "./placement.ts"
import { orphanSweep } from "./sweep.ts"
import { randomBytes } from "node:crypto"
import { join } from "node:path"
import type { EventKind, LeaseAsk, LeaseView, PoolView } from "../../contracts/leases.ts"
import {
  ANSWER_WITHIN_MS,
  fullBecause,
  hasCapacity,
  idleAction,
  leastRecentlyUsed,
  LATE_ONES_APART_MS,
  MINUTE,
  notYetSeen,
  WAITS_FOR_ROOM_MS,
  type Full,
  type Lacks,
} from "../../core/policy.ts"
import { fill, type Config, type Pool, type Variant } from "../config.ts"
import { Journal } from "./events.ts"
import {
  instancePrefix,
  isActive,
  isLive,
  keptBy,
  HOST_FORGOT_MS,
  varsOf,
  RUNNING,
  LeaseError,
  type Instance,
  type Lease,
  type Runner,
  type Started,
  type State,
} from "./model.ts"
import { duration, Views } from "./views.ts"

const database = (i: Instance): i is Instance & { leaseId: string; launch: NonNullable<Instance["launch"]> } =>
  i.driver === "supabase" && !!i.leaseId && !!i.launch

const DAY = 24 * 3_600_000
const CLEANUP_AT_MOST_MS = MINUTE
const UNSEEN_KEPT = 32
const mint = (prefix: string): string => `${prefix}-${randomBytes(4).toString("hex")}`

export class Engine {
  private readonly placement: ReturnType<typeof placement>
  private readonly views: Views
  private readonly journal: Journal
  private readonly sweepOrphans: () => Promise<readonly string[]>
  limit(pool: string, limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > this.pool(pool).slots)
      throw new LeaseError("Invalid pool limit")
    this.state.limits ??= {}
    this.state.limits[pool] = limit
  }
  full(full: Full | null) {
    const cleared = this.state.full && full === null
    this.state.full = full
    if (cleared) {
      this.admitAll()
      this.changed()
    }
  }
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
    this.views = new Views(config, state, () => runner.now(), () => this.pressure().lacks)
    this.placement = placement(state, runner)
    this.journal = new Journal(state, () => runner.now())
    this.sweepOrphans = orphanSweep(config, state, runner)
    // With nothing leased yet, the watch over idle time starts here.
    if (Object.keys(state.leases).length === 0) state.beatAt ??= runner.now()
    for (const lease of Object.values(state.leases)) {
      lease.asked ??= null
      lease.sparedUntil ??= 0
    }
  }

  private readonly pending = new Set<Promise<void>>()

  private background(task: Promise<void>) {
    this.pending.add(task)
    void task
      .catch((error) => process.stderr.write("leasehold background task failed: " + String(error) + "\n"))
      .finally(() => this.pending.delete(task))
  }

  // The daemon stops accepting requests and scheduling ticks before calling this.
  // A completion can enqueue further work, e.g. stop a launch released mid-flight.
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending])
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

  instanceOf(lease: Lease) {
    return this.views.instanceOf(lease)
  }
  // Reads the project a database was built from again, for an answer that hands it out or brings it
  // back. While the project cannot be read, what was known of it stands.
  async compareProject(lease: Lease): Promise<void> {
    if (this.config.pools[lease.pool]?.driver !== "supabase" || !isActive(lease)) return
    if (lease.instance === null || !lease.launch) return
    const digest = await digestOf(lease.launch, lease.variant)
    if (digest !== null) lease.projectChanged = digest !== lease.launch.digest || undefined
  }

  async verified(lease: Lease): Promise<LeaseView> {
    await this.compareProject(lease)
    const instance = this.instanceOf(lease)
    if (lease.state === "ready" && instance?.state === "ready") {
      try {
        if (database(instance)) {
          const details = await checkStack(instance)
          if (details.dbUrl !== instance.outputs.DATABASE_URL) throw new LeaseError("Supabase login changed")
        } else if (instance.driver === "chrome") {
          if (!this.runner.alive(instance) || (await chromeSocket(instance.port)) !== instance.outputs.CDP_WS_ENDPOINT)
            throw new LeaseError("Chrome debugger changed")
        }
      } catch {
        if (lease.state !== "ready" || lease.instance !== instance.id) return this.view(lease)
        if (database(instance) && (await isMissing(instance)) && instance.state === "ready") {
          this.end(
            lease,
            "stopped",
            "The database stopped. Do not use the saved address. Ask again to resume.",
            "failed",
          )
          this.background(this.takeDown(instance, null, "the database stopped"))
          this.changed()
          return this.view(lease)
        }
        const reason = "Cannot verify this connection. Do not use the saved address. Retry held."
        return { ...this.view(lease), state: "failed", reason, message: reason, outputs: null, port: null }
      }
    }
    return this.view(lease)
  }
  view(lease: Lease) {
    return this.views.view(lease)
  }
  list(filter?: Parameters<Views["list"]>[0]) {
    return this.views.list(filter)
  }
  inventory(pool: string | undefined, holder: string | null) {
    return this.views.inventory(pool, holder)
  }
  pools(): readonly PoolView[] {
    return this.views.pools()
  }

  private leasesOn(instance: Instance): Lease[] {
    return Object.values(this.state.leases).filter((one) => one.instance === instance.id && isLive(one))
  }

  // ---- events and waiting --------------------------------------------------

  private emit(lease: Lease, kind: EventKind): void {
    this.journal.emit(lease, kind, this.view(lease).message)
  }

  private changed(): void {
    this.save(this.state)
    this.journal.wake()
  }

  waitSettled(id: string, timeoutMs: number, signal?: AbortSignal) {
    return this.journal.waitSettled(() => this.view(this.lease(id)), timeoutMs, signal)
  }

  eventsSince(since: number, holder: string | null, timeoutMs: number, signal?: AbortSignal) {
    return this.journal.eventsSince(since, holder, timeoutMs, signal)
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
    let held = Object.values(this.state.leases).find(
      (one) => isActive(one) && one.holder.id === ask.holder.id && one.pool === pool.name && one.variant === variant,
    )
    const changed =
      held !== undefined &&
      (held.launch?.digest !== ask.launch?.digest ||
        (pool.driver === "server" &&
          (held.launch?.workspace !== ask.launch?.workspace || held.launch?.command !== ask.launch?.command)))
    if (held && changed && held.launch?.workspace !== ask.launch?.workspace)
      throw new LeaseError("Release this lease before changing its workspace")
    if (held && pool.driver === "supabase" && held.instance !== null) {
      if (ask.launch?.digest) held.projectChanged = changed || undefined
    } else if (held && changed && !ask.launch?.problem) {
      // Nothing is lost: a server has no data here, and this database was not built yet.
      this.release(held.id, "the workspace inputs changed")
      held = undefined
    }
    if (held === undefined && pool.driver === "supabase" && !ask.launch?.digest)
      throw new LeaseError(ask.launch?.problem ?? "Supabase requires a verified workspace")
    if (held !== undefined) {
      if (ask.envFile != null && held.envFile !== ask.envFile)
        throw new LeaseError("release the current lease before choosing another env file")
      if (ask.keep !== undefined) held.keep = ask.keep
      // What one may take is the machine's word of now. It counts from the next start on.
      if (held.launch && ask.launch)
        held.launch = { ...held.launch, cores: ask.launch.cores, memoryMb: ask.launch.memoryMb }
      return this.using(held.id)
    }
    const now = this.runner.now()
    let id = mint("l")
    while (Object.hasOwn(this.state.leases, id)) id = mint("l")
    const lease: Lease = {
      id,
      launch: ask.launch,
      ...(pool.host ? { host: pool.host } : {}),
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
    this.admitTo(pool)
    if (lease.state === "queued") this.emit(lease, "queued")
    this.changed()
    return this.view(lease)
  }

  // Use of a lease, whoever saw it, is also the answer when its holder was asked for it.
  private used(lease: Lease, now: number): void {
    lease.usedAt = Math.max(now, lease.usedAt)
    lease.asked = null
  }

  // The holder says it still uses its lease: it counts as use, and brings a stopped lease back.
  using(id: string): LeaseView {
    const lease = this.lease(id)
    if (!isActive(lease)) return this.view(lease)
    const now = this.runner.now()
    const asked = lease.asked !== null
    this.used(lease, now)
    if (asked) {
      const contention = this.config.pools[lease.pool]?.contention
      if (contention != null) lease.sparedUntil = now + contention.spareMs
    }
    if (lease.state === "stopped") {
      lease.state = "queued"
      lease.waitsSince = now
      lease.reason = null
      if (this.pool(lease.pool).driver !== "supabase") lease.instance = null
      this.admitTo(this.pool(lease.pool))
      if (lease.state === "queued") this.emit(lease, "queued")
    }
    this.changed()
    return this.view(lease)
  }

  // The holder is at work, on whatever it may be. It answers for what it holds and starts nothing again.
  atWork(holder: string): void {
    const now = this.runner.now()
    const mine = Object.values(this.state.leases).filter((one) => one.holder.id === holder && one.state === "ready")
    for (const lease of mine) this.used(lease, now)
    if (mine.length > 0) this.changed()
  }

  // A host names a holder of its own, which it will say has ended when it does.
  vouch(holder: string): void {
    this.state.named = { ...this.state.named, [holder]: this.runner.now() }
  }

  keep(id: string, keep: boolean): LeaseView {
    const lease = this.lease(id)
    if (isActive(lease)) {
      lease.keep = keep
      this.used(lease, this.runner.now())
      this.changed()
    }
    return this.view(lease)
  }

  release(id: string, reason: string | null = null): LeaseView {
    const lease = this.lease(id)
    if (lease.state === "failed") {
      lease.state = "released"
      this.changed()
      return this.view(lease)
    }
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
    const now = this.runner.now()
    if (state === "stopped") lease.stopped = { at: now, since: now }
    else lease.endedAt = now
    if (lease.envFile !== null) this.background(this.runner.clearEnv(lease.envFile, lease.id))
    // The lease's folder says what there is to clean up. Whoever takes the instance down removes it, last.
    if (state !== "stopped" && (instance === null || instance.state === "stopped")) {
      if (instance && database(instance)) this.background(this.takeDown(instance, null))
      else if (this.keepsDir(lease)) this.background(this.runner.removeDir(this.leaseDir(lease)))
    }
    this.emit(lease, kind)
    if (this.config.pools[lease.pool]?.driver === "host") {
      if (instance) delete this.state.instances[instance.id]
      delete this.state.leases[lease.id]
    }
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
    if (this.state.full) this.admitInOneLine()
    else for (const pool of Object.values(this.config.pools)) this.admit(pool)
  }

  // The machine is one queue. Whoever asked first is first, whatever it asked for, and is passed
  // only by one the machine held back too long, or while its own pool has no room for it.
  private admitInOneLine(): void {
    const now = this.runner.now()
    const line = this.views.queue(null)
    if (!line.length) return
    const pressure = this.pressure()
    const slots = new Map<Pool, number[]>()
    for (const lease of line) {
      const pool = this.pool(lease.pool)
      if (this.shares(pool, lease) || this.waitsForItself(lease)) continue
      const free = slots.get(pool) ?? this.free(pool)
      slots.set(pool, free)
      const slot = this.slotFor(free, lease)
      if (slot === null) {
        delete lease.heldSince
        continue
      }
      lease.heldSince ??= now
      if (pressure.lacks(lease) && (now - lease.heldSince < WAITS_FOR_ROOM_MS || pressure.recent)) continue
      this.launch(pool, lease, slot)
      pressure.started(pool, lease)
      slots.delete(pool)
    }
  }

  private admitTo(pool: Pool): void {
    if (this.state.full) this.admitInOneLine()
    else this.admit(pool)
  }

  // One reading per admission pass or listing. An agent requesting its own work counts only once.
  private pressure() {
    const full = this.state.full
    const room = full ? this.runner.room() : null
    const now = this.runner.now()
    const own = new Map<string, number>()
    let unseen = 0
    let recent = false
    for (const one of Object.values(this.state.instances)) {
      if (!RUNNING.includes(one.state)) continue
      const age = now - one.startedAt
      if (age >= 0 && age < LATE_ONES_APART_MS) recent = true
      const weight = notYetSeen(age)
      unseen += weight
      if (one.driver === "host") {
        const owner = this.state.leases[one.leaseId!]?.holder.id
        if (owner) own.set(owner, (own.get(owner) ?? 0) + weight)
      }
    }
    return {
      get recent() {
        return recent
      },
      lacks: (lease: Lease): Lacks | null =>
        full && room ? fullBecause(room, unseen - (own.get(lease.holder.id) ?? 0), full) : null,
      started: (pool: Pool, lease: Lease) => {
        recent = true
        unseen++
        if (pool.driver === "host") own.set(lease.holder.id, 1)
      },
    }
  }

  private admit(pool: Pool): void {
    for (const lease of this.views.queue(pool.name)) {
      if (this.shares(pool, lease) || this.waitsForItself(lease)) continue
      const slot = this.slotFor(this.free(pool), lease)
      if (slot === null) return
      this.launch(pool, lease, slot)
    }
  }

  // Gives a lease of a shared pool the instance that is there.
  private shares(pool: Pool, lease: Lease): boolean {
    if (pool.mode !== "shared") return false
    const live = Object.values(this.state.instances).find(
      (one) =>
        one.pool === pool.name &&
        one.variant === lease.variant &&
        (one.state === "starting" || one.state === "ready"),
    )
    if (live === undefined) return false
    this.attach(lease, live)
    return true
  }

  // Where a lease can start, or null while its pool has no room.
  private free(pool: Pool): number[] {
    return hasCapacity(this.views.running(pool.name), 0, this.views.maximum(pool.name))
      ? this.placement.freeSlots(pool)
      : []
  }

  private slotFor(free: number[], lease: Lease): number | null {
    const previous = this.instanceOf(lease)
    return (previous && database(previous) && free.includes(previous.slot) ? previous.slot : free[0]) ?? null
  }

  // A lease that comes back waits until what it had before is closed. No room helps it until then.
  private waitsForItself(lease: Lease): boolean {
    return (
      this.keepsDir(lease) &&
      Object.values(this.state.instances).some(
        (one) => one.workdir === this.leaseDir(lease) && one.state === "stopping",
      )
    )
  }

  private attach(lease: Lease, instance: Instance): void {
    delete lease.heldSince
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
    this.background(
      this.runner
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
        }),
    )
  }

  private launch(pool: Pool, lease: Lease, slot: number): void {
    const comesBack = lease.instance !== null
    const id = mint(instancePrefix(this.config.home, pool.name))
    const keepsDir = this.keepsDir(lease)
    const instance: Instance = {
      id,
      leaseId: lease.id,
      launch: lease.launch,
      driver: pool.driver,
      pool: pool.name,
      variant: lease.variant,
      slot,
      port: this.placement.portOf(pool, slot),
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
    if (pool.driver === "host") instance.state = "ready"
    this.attach(lease, instance)
    if (pool.driver === "host") return
    const start = async () => {
      if (comesBack) await this.compareProject(lease)
      this.started(pool, instance, await this.placement.start(pool, instance))
    }
    this.background(start())
  }

  private started(pool: Pool, instance: Instance, started: Started): void {
    const variant = pool.variants[instance.variant] as Variant
    if (instance.state !== "starting") {
      // Everyone let go while it started: make sure nothing is left.
      if (started.kind === "started") instance.pgid = started.pgid
      this.background(this.takeDown(instance, variant))
      return
    }
    const leases = this.leasesOn(instance)
    if (started.kind === "failed" && started.preserve && database(instance)) {
      // A failed resume cannot authorize deleting a previously usable volume.
      for (const lease of leases) this.end(lease, "stopped", started.why, "failed")
      instance.reason = started.why
      this.background(this.takeDown(instance, variant))
      this.changed()
      return
    }
    if (started.kind === "failed") {
      instance.state = "failed"
      instance.reason = started.why
      for (const lease of leases) this.end(lease, "failed", started.why, "failed")
      if (database(instance)) this.background(this.takeDown(instance, variant))
      else this.background(this.runner.removeDir(instance.workdir))
    } else {
      instance.pgid = started.pgid
      instance.boot = started.boot
      instance.state = "ready"
      const vars = varsOf(instance, null)
      instance.outputs = {
        ...Object.fromEntries(Object.entries(variant.outputs).map(([k, v]) => [k, fill(v, vars)])),
        ...started.outputs,
      }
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
      this.background(this.takeDown(instance, pool?.variants[instance.variant] ?? null))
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
    if (database(instance)) {
      instance.state = "stopping"
      try {
        const owner = this.state.leases[instance.leaseId]
        const keep = !!owner && isActive(owner)
        if (keep) owner.diskMb = await diskMb(instance).catch(() => owner.diskMb)
        await stopStack(instance, keep)
        if (keep && !isActive(owner)) await stopStack(instance, false)
        if (!owner || !isActive(owner)) await this.runner.removeDir(instance.workdir)
        instance.state = "stopped"
        instance.outputs = {}
        instance.cleanupAt = undefined
        instance.cleanupWhy = undefined
        this.prune()
        this.admitAll()
      } catch (error) {
        // Keep the slot and project metadata until Docker confirms cleanup.
        instance.cleanupTries = (instance.cleanupTries ?? 0) + 1
        instance.cleanupAt =
          this.runner.now() + Math.min(CLEANUP_AT_MOST_MS, 1000 * 2 ** Math.min(6, instance.cleanupTries))
        instance.cleanupWhy = (error as Error).message
        process.stderr.write("leasehold: retrying Supabase cleanup: " + String(error) + "\n")
      }
      this.changed()
      return
    }
    try {
      if (variant !== null) await this.runner.stop(instance, variant, varsOf(instance, null))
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
    for (const lease of Object.values(this.state.leases)) {
      const pool = this.config.pools[lease.pool]
      if (pool?.driver === "host" && pool.host !== lease.host)
        this.end(lease, "released", "the host reopens its turns", "released")
    }
    for (const instance of Object.values(this.state.instances)) {
      // Process group IDs can be recycled even during one boot. Verify an inherited
      // marker before adopting a group or sending it any signal from saved state.
      if (database(instance)) {
        if (instance.state === "starting") {
          // Its build may have left containers on the ports of its slot. The lease stays
          // tied to it, so that ending the lease ends them too.
          instance.state = "stopping"
          for (const lease of this.leasesOn(instance)) lease.state = "queued"
        }
        if (instance.state === "stopping") instance.cleanupAt = this.runner.now()
        continue
      }
      if (instance.driver === "host") continue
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

  // Called on a timer, also while the beat before is still under way.
  async tick(): Promise<void> {
    this.watch(this.runner.now())
    if (this.ticking) return
    this.ticking = true
    try {
      await this.beat()
    } finally {
      this.ticking = false
    }
  }

  // Idle time passes while somebody watches. The timer goes on while a beat takes long, and stops
  // while the machine sleeps, while no Leasehold runs and when the clock jumps. All but an ordinary
  // stretch between two of its ticks is taken out of every wait.
  private watch(now: number): void {
    const passed = Math.max(0, now - (this.state.beatAt ?? 0))
    const unseen = Math.max(0, passed - Math.max(MINUTE, 3 * this.config.tickMs))
    this.state.beatAt = now
    if (unseen > 0) this.state.unseen = [...(this.state.unseen ?? []), { until: now, ms: unseen }].slice(-UNSEEN_KEPT)
    // A clock set back would leave some of these ahead of it, waiting for a time that is far off.
    const later = (at: number): number => Math.min(now, at + unseen)
    for (const lease of Object.values(this.state.leases)) {
      if (!isActive(lease)) continue
      lease.usedAt = later(lease.usedAt)
      if (lease.heldSince !== undefined) lease.heldSince = later(lease.heldSince)
      if (lease.asked !== null) lease.asked = { ...lease.asked, at: later(lease.asked.at) }
      if (lease.stopped) lease.stopped.since = later(lease.stopped.since)
      const spareMs = this.config.pools[lease.pool]?.contention?.spareMs ?? 0
      lease.sparedUntil = Math.min(lease.sparedUntil, now + spareMs)
    }
    for (const [holder, at] of Object.entries(this.state.named ?? {})) this.state.named![holder] = later(at)
    for (const instance of Object.values(this.state.instances)) {
      if (instance.cleanupAt !== undefined)
        instance.cleanupAt = Math.min(instance.cleanupAt, now + CLEANUP_AT_MOST_MS)
      if (instance.emptySince !== null) instance.emptySince = Math.min(instance.emptySince, now)
    }
    this.lastSweep = Math.min(this.lastSweep, now)
  }

  // An id is given to another process once its own has ended, at the latest after a restart of the machine.
  private async endReplaced(): Promise<void> {
    const held = Object.values(this.state.leases).filter((one) => isActive(one) && one.holder.pid !== null)
    const found = await this.runner.processes([...new Set(held.map((one) => one.holder.pid!))])
    for (const lease of held) {
      const process = found.get(lease.holder.pid!)
      if (process === undefined || !isActive(lease)) continue
      lease.process ??= process
      if (lease.process !== process)
        this.end(lease, "released", `its holder (pid ${lease.holder.pid}) exited`, "reaped")
    }
  }

  // The word of a host that no longer names its holder is worth nothing after a while. Only time in
  // which Leasehold runs counts, and it runs under its host: one that is off forgets nobody.
  private forget(now: number): void {
    for (const [holder, at] of Object.entries(this.state.named ?? {})) {
      if (now - at < HOST_FORGOT_MS) continue
      delete this.state.named![holder]
      const why = `its host has not named its holder for ${duration(HOST_FORGOT_MS)}`
      for (const lease of Object.values(this.state.leases))
        if (lease.holder.id === holder && lease.holder.pid === null && lease.state === "stopped")
          this.end(lease, "released", why, "reaped")
    }
  }

  // How much of the last stretch of time somebody watched.
  private seenOf(ms: number, now: number): number {
    const unseen = (this.state.unseen ?? []).filter((one) => one.until > now - ms)
    return Math.max(0, ms - unseen.reduce((sum, one) => sum + one.ms, 0))
  }

  private async beat(): Promise<void> {
    const now = this.runner.now()
    // Leases with a client at work in them. It may have been silent for a while, but not for the limit.
    const busy = new Set<Lease>()
    for (const instance of Object.values(this.state.instances)) {
      if (
        database(instance) &&
        instance.state === "stopping" &&
        instance.cleanupAt !== undefined &&
        instance.cleanupAt <= now
      ) {
        instance.cleanupAt = undefined
        this.background(this.takeDown(instance, null))
      }
      if (instance.state !== "ready") continue
      const pool = this.config.pools[instance.pool]
      const variant = pool?.variants[instance.variant]
      if (pool === undefined || variant === undefined) {
        this.lost(instance, "its pool is no longer in the config", "killed")
        this.background(this.takeDown(instance, null))
        continue
      }
      if (database(instance)) {
        if ((await isMissing(instance)) && instance.state === "ready") {
          for (const lease of this.leasesOn(instance))
            this.end(
              lease,
              "stopped",
              "Database stopped. Do not use the saved address. Ask again to resume.",
              "failed",
            )
          this.background(this.takeDown(instance, null, "the database stopped"))
        }
        for (const lease of this.leasesOn(instance)) {
          if (instance.state !== "ready" || !this.isQuiet(lease, now)) continue
          const silent = await clientSilentFor(instance).catch(() => null)
          if (silent === null || lease.state !== "ready") continue
          const seen = this.seenOf(silent, now)
          if (seen >= this.idleLimit(lease)) continue
          this.used(lease, now - seen)
          busy.add(lease)
        }
        continue
      }
      if (instance.driver === "host") continue
      if (!this.runner.alive(instance)) {
        this.lost(instance, "it exited on its own")
        this.background(this.takeDown(instance, variant))
        continue
      }
      const maxMemoryMb = instance.launch?.memoryMb ?? pool.maxMemoryMb
      if (maxMemoryMb !== null) {
        const used = await this.runner.memoryMb(instance)
        if (instance.state !== "ready") continue
        if (used !== null && used > maxMemoryMb) {
          this.lost(
            instance,
            `it used ${Math.round(used)} MB, over the ${pool.name} pool's ${maxMemoryMb} MB cap, so it was stopped to protect the machine`,
            "killed",
          )
          this.background(this.takeDown(instance, variant))
          continue
        }
      }
      if (variant.activity !== null) {
        const seen = await this.runner
          .activity(variant, { ...varsOf(instance, null), ...instance.outputs })
          .catch(() => null)
        if (seen !== null) {
          const counted = /^\d+$/.test(seen)
            ? Number(seen) > 0
            : instance.activity !== null && seen !== instance.activity
          if (counted) for (const lease of this.leasesOn(instance)) this.used(lease, now)
          instance.activity = seen
        }
      }
    }
    const sweeps = now - this.lastSweep >= this.config.sweepEveryMs
    if (sweeps) await this.endReplaced()
    this.forget(now)
    for (const lease of Object.values(this.state.leases)) {
      if (!isActive(lease)) continue
      const pool = this.config.pools[lease.pool]
      if (lease.holder.pid !== null && !this.runner.holderAlive(lease.holder.pid))
        this.end(lease, "released", `its holder (pid ${lease.holder.pid}) exited`, "reaped")
      else if (pool === undefined) this.end(lease, "failed", "its pool is no longer in the config", "failed")
      else if (lease.state === "stopped") {
        const kept = keptBy(this.state, lease, pool)
        const why = `stopped for ${duration(this.views.stoppedFor(lease))}, and nobody came back`
        if (kept.by === "nobody" && now >= kept.until) this.end(lease, "released", why, "reaped")
      }
    }
    this.askTheQuiet(now, busy)
    this.settleInstances()
    this.admitAll()
    if (sweeps) {
      this.lastSweep = now
      await this.sweep()
    }
    this.changed()
  }

  private idleLimit(lease: Lease): number {
    return lease.launch?.idleMs ?? this.pool(lease.pool).idleMs
  }

  // The first who could use room in a full pool.
  private waiterFor(pool: Pool): Lease | undefined {
    if (this.views.running(pool.name) < this.views.maximum(pool.name)) return undefined
    return this.views.queue(pool.name).find((one) => !this.waitsForItself(one))
  }

  // Whether nothing was heard of a lease for so long that its holder is asked, or was already.
  private isQuiet(lease: Lease, now: number): boolean {
    return (
      lease.state === "ready" &&
      (lease.asked !== null || this.isIdle(lease, now) || this.couldMakeRoom(lease, now))
    )
  }

  private isIdle(lease: Lease, now: number): boolean {
    return idleAction(this.pool(lease.pool).idlePolicy, lease.keep, now - lease.usedAt, this.idleLimit(lease)) !== null
  }

  private couldMakeRoom(lease: Lease, now: number): boolean {
    const pool = this.pool(lease.pool)
    const waiter = this.waiterFor(pool)
    return (
      waiter !== undefined &&
      pool.contention !== null &&
      !lease.keep &&
      lease.sparedUntil <= now &&
      now - lease.usedAt >= pool.contention.askAfterMs &&
      lease.holder.id !== waiter.holder.id
    )
  }

  // One question ends every lease nobody speaks for: does its holder still need it? It is asked
  // after the idle limit, and sooner, one holder at a time, when another lease waits for the room.
  // Use answers it. Without an answer in time the lease is given back.
  private askTheQuiet(now: number, busy: ReadonlySet<Lease>): void {
    for (const pool of Object.values(this.config.pools)) {
      const { contention } = pool
      const waiter = contention === null ? undefined : this.waiterFor(pool)
      const ready = Object.values(this.state.leases).filter((one) => one.pool === pool.name && one.state === "ready")
      const ask = (lease: Lease, waits: string | null): void => {
        lease.asked = { at: now, for: waits }
        this.emit(lease, "asked")
      }
      // The one who waited is served or gone.
      for (const one of ready) if (one.asked?.for != null && one.asked.for !== waiter?.id) one.asked = null
      const within = contention?.answerWithinMs ?? ANSWER_WITHIN_MS
      const late = ready.filter((one) => one.asked !== null && now - one.asked.at >= within)
      for (const one of late) {
        if (one.asked?.for != null && contention?.unanswered === "spare") {
          one.asked = null
          one.sparedUntil = now + contention.spareMs
          continue
        }
        const why =
          one.asked?.for != null && waiter !== undefined
            ? `${waiter.holder.label ?? waiter.holder.id} was waiting and it did not answer within ${duration(within)}`
            : `unused for ${duration(now - one.usedAt)}, and it did not answer within ${duration(within)}`
        if (this.keepsDir(one)) this.end(one, "stopped", why, "stopped")
        else this.end(one, "released", why, "reaped")
      }
      const quiet = ready.filter((one) => one.state === "ready" && one.asked === null && !busy.has(one))
      for (const one of quiet) if (this.isIdle(one, now)) ask(one, null)
      // Room is on its way as long as somebody was asked, or just now had to go.
      if (waiter === undefined || late.length > 0 || ready.some((one) => one.asked !== null)) continue
      const candidate = leastRecentlyUsed(
        quiet.filter((one) => this.couldMakeRoom(one, now)),
        (one) => one.usedAt,
        (one) => one.id,
      )
      if (candidate !== null) ask(candidate, waiter.id)
    }
  }

  sweep(): Promise<readonly string[]> {
    return this.sweepOrphans()
  }
}
