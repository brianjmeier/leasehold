import { projectChangedWords, type LeaseView, type PoolView } from "../../contracts/leases.ts"
import { ANSWER_WITHIN_MS, type Lacks } from "../../core/policy.ts"
import { fill, type Config } from "../config.ts"
import { askedAt, isActive, keptBy, varsOf, RUNNING, type Instance, type Lease, type State } from "./model.ts"

type Filter = { holder?: string | null; pool?: string | null; all?: boolean }
type Pressure = (lease: Lease) => Lacks | null
type Wait = { position: number; running: number; most: number; lacks: Lacks | null }

const DAY = 24 * 3_600_000

export const duration = (ms: number): string => {
  if (ms >= 2 * DAY) return `${Math.round((ms / DAY) * 10) / 10} days`
  if (ms >= 3_600_000) return `${Math.round(ms / 360_000) / 10} h`
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`
  return `${Math.max(1, Math.round(ms / 1000))} s`
}

export class Views {
  private readonly config: Config
  private readonly state: State
  private readonly now: () => number
  private readonly pressure: () => Pressure

  constructor(
    config: Config,
    state: State,
    now: () => number,
    pressure: () => Pressure,
  ) {
    this.config = config
    this.state = state
    this.now = now
    this.pressure = pressure
  }

  instanceOf(lease: Lease): Instance | null {
    return lease.instance === null ? null : (this.state.instances[lease.instance] ?? null)
  }

  stoppedFor(lease: Lease): number {
    return lease.stopped === undefined ? 0 : Math.max(0, this.now() - lease.stopped.at)
  }

  // What becomes of the data of a stopped lease, and what it takes meanwhile.
  private keptWords(lease: Lease): string {
    const pool = this.config.pools[lease.pool]
    const data = `its data${lease.diskMb === undefined ? "" : ` (${lease.diskMb} MB)`}`
    const kept = pool === undefined ? null : keptBy(this.state, lease, pool)
    return kept?.by === "nobody"
      ? `${data} is deleted in ${duration(Math.max(0, kept.until - this.now()))} unless you ask for it again`
      : `${data} is kept until you release it or end`
  }

  private waits(detail: boolean) {
    let pressure: Pressure | undefined
    const pools = new Map<string, { running: number; most: number; positions: Map<string, number> }>()
    return (lease: Lease): Wait | null => {
      if (lease.state !== "queued") return null
      const pool = lease.pool
      let line = pools.get(pool)
      if (!line) {
        const positions = new Map(this.queue(pool).map((one, i) => [one.id, i + 1]))
        line = { positions, running: this.running(pool), most: this.maximum(pool) }
        pools.set(pool, line)
      }
      const { running, most, positions } = line
      const lacks = detail && running < most ? (pressure ??= this.pressure())(lease) : null
      return { running, most, position: positions.get(lease.id)!, lacks }
    }
  }

  view(lease: Lease, wait = lease.state === "queued" ? this.waits(true)(lease) : null): LeaseView {
    const pool = this.config.pools[lease.pool]
    const instance = this.instanceOf(lease)
    const now = this.now()
    const idleLeftMs =
      lease.state === "ready" && !lease.keep && pool !== undefined
        ? Math.max(0, lease.usedAt + (lease.launch?.idleMs ?? pool.idleMs) - now)
        : null
    const outputs = lease.state === "ready" && instance !== null ? instance.outputs : null
    return {
      id: lease.id,
      ...(lease.projectChanged ? { projectChanged: true } : {}),
      ...(lease.state === "stopped" ? { stoppedForMs: this.stoppedFor(lease) } : {}),
      ...(lease.state === "stopped" && lease.diskMb !== undefined ? { diskMb: lease.diskMb } : {}),
      ...(lease.launch?.label ? { label: lease.launch.label } : {}),
      ...(outputs && instance?.driver === "chrome" ? { profileDir: instance.workdir + "/profile" } : {}),
      ...(outputs && instance?.checkout ? { checkout: instance.checkout } : {}),
      pool: lease.pool,
      variant: lease.variant,
      state: lease.state,
      holder: lease.holder,
      reason: lease.reason,
      outputs,
      port: lease.state === "ready" ? (instance?.port ?? null) : null,
      envFile: lease.envFile,
      keep: lease.keep,
      position: wait?.position ?? null,
      idleLeftMs,
      asked: lease.asked,
      message: this.messageOf(lease, instance, idleLeftMs, wait),
      ...(wait?.lacks ? { lacks: wait.lacks } : {}),
    }
  }

  private messageOf(
    lease: Lease,
    instance: Instance | null,
    idleLeftMs: number | null,
    wait: Wait | null,
  ): string {
    const what = `${lease.variant} ${lease.pool}`
    const pool = this.config.pools[lease.pool]
    const changed = lease.projectChanged ? "\n" + projectChangedWords(lease.id) : ""
    if (lease.state === "queued" && instance?.state === "stopping") {
      const why = instance.cleanupWhy === undefined ? "" : ` That keeps failing (${instance.cleanupWhy}), and is tried again.`
      return `Lease ${lease.id}: your ${what} waits for its earlier containers to close.${why} You will be told when it is ready; do not start one yourself.${changed}`
    }
    if (wait) {
      const { running, most, position, lacks } = wait
      const room =
        lacks === null
          ? `room (${running} of ${most} running, you are number ${position} in line)`
          : `the machine, which has too little ${lacks === "memory" ? "memory" : "of its processor"} free (you are number ${position} in line)`
      return `Lease ${lease.id}: your ${what} waits for ${room}. You will be told when it is ready; do not start one yourself.${changed}`
    }
    if (lease.state === "starting")
      return `Lease ${lease.id}: your ${what} is starting. You will be told when it is ready; wait for it rather than starting one yourself.${changed}`
    if (lease.state === "failed")
      return `Lease ${lease.id}: your ${what} failed: ${lease.reason ?? "no reason given"}. Ask again for a new one; do not start one yourself.`
    if (lease.state === "released")
      return `Lease ${lease.id}: your ${what} was released${lease.reason === null ? "" : ` (${lease.reason})`}. Ask again if you still need one.`
    if (lease.state === "stopped")
      return `Lease ${lease.id}: your ${what} was stopped${this.stoppedFor(lease) < 60_000 ? "" : ` ${duration(this.stoppedFor(lease))} ago`}${lease.reason === null ? "" : ` (${lease.reason})`}; ${this.keptWords(lease)}. Say you are using it (or ask again) to bring it back, and release it when you no longer need it, which deletes its data.${changed}`
    if (instance === null || pool === undefined) return `Lease ${lease.id} is ready.`
    const variant = pool.variants[lease.variant]
    const vars = { ...varsOf(instance, lease), ...instance.outputs }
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
    const limit = duration(lease.launch?.idleMs ?? pool.idleMs)
    const idle =
      idleLeftMs === null || lease.asked !== null
        ? ""
        : `\nIf nothing is heard of it for ${limit}, you are asked whether you still need it.`
    const asked =
      lease.asked === null
        ? ""
        : `\n${lease.asked.for === null ? `Nothing was heard of it for ${limit}` : `Someone is waiting for a ${lease.pool}`}: if you still need this one, say you are using it; otherwise release it now. Without an answer it is ${pool.idlePolicy === "stop" ? "stopped (data kept)" : "released"} within ${duration(pool.contention?.answerWithinMs ?? ANSWER_WITHIN_MS)}.`
    return `${head}${changed}${env}${idle}${asked}`
  }

  private matching(filter: Filter) {
    return Object.values(this.state.leases)
      .filter((one) =>
        (filter.all === true || isActive(one)) &&
        (filter.holder == null || one.holder.id === filter.holder) &&
        (filter.pool == null || one.pool === filter.pool),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  list(filter: Filter = {}): LeaseView[] {
    const wait = this.waits(true)
    return this.matching(filter).map((one) => this.view(one, wait(one)))
  }

  // Only the last lease per owner goes to the board, without messages or connection values.
  inventory(pool: string | undefined, holder: string | null) {
    const latest = new Map(this.matching({ pool, holder, all: true }).map((one) => [one.holder.id, one]))
    const wait = this.waits(false)
    return [...latest.values()].filter((one) => one.state !== "released").map((one) => ({
      id: one.id,
      owner: one.holder.id,
      state: one.state,
      variant: one.variant,
      keep: one.keep,
      position: wait(one)?.position ?? null,
      port: one.state === "ready" ? (this.instanceOf(one)?.port ?? null) : null,
      label: one.launch?.label ?? null,
      stoppedForMs: one.state === "stopped" ? this.stoppedFor(one) : null,
      diskMb: one.state === "stopped" ? (one.diskMb ?? null) : null,
    }))
  }

  maximum(pool: string): number {
    return this.state.limits?.[pool] ?? this.config.pools[pool]?.maxRunning ?? 0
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
      maxRunning: this.maximum(pool.name),
      waiting: this.queue(pool.name).length,
      idleMs: pool.idleMs,
    }))
  }

  running(pool: string): number {
    return Object.values(this.state.instances).filter((one) => one.pool === pool && RUNNING.includes(one.state)).length
  }

  queue(pool: string | null): Lease[] {
    return Object.values(this.state.leases)
      .filter((one) => one.state === "queued" && (pool === null ? Object.hasOwn(this.config.pools, one.pool) : one.pool === pool))
      .sort((a, b) => (this.state.full ? askedAt(a) - askedAt(b) : a.createdAt - b.createdAt)) // stable: same-millisecond asks keep their order
  }
}
