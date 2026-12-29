import { projectChangedWords, type LeaseView, type PoolView } from "../../contracts/leases.ts"
import { ANSWER_WITHIN_MS, type Lacks } from "../../core/policy.ts"
import { fill, type Config } from "../config.ts"
import { askedAt, isActive, keptBy, varsOf, RUNNING, type Instance, type Lease, type State } from "./model.ts"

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
  private readonly lacks: (lease: Lease) => Lacks | null

  constructor(
    config: Config,
    state: State,
    now: () => number,
    lacks: (lease: Lease) => Lacks | null,
  ) {
    this.config = config
    this.state = state
    this.now = now
    this.lacks = lacks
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

  view(lease: Lease): LeaseView {
    const pool = this.config.pools[lease.pool]
    const instance = this.instanceOf(lease)
    const now = this.now()
    const position =
      lease.state === "queued" ? this.queue(lease.pool).findIndex((one) => one.id === lease.id) + 1 : null
    const idleLeftMs =
      lease.state === "ready" && !lease.keep && pool !== undefined
        ? Math.max(0, lease.usedAt + (lease.launch?.idleMs ?? pool.idleMs) - now)
        : null
    const most = this.state.limits?.[lease.pool] ?? pool?.maxRunning ?? 0
    const lacks = lease.state === "queued" && this.running(lease.pool) < most ? this.lacks(lease) : null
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
      position,
      idleLeftMs,
      asked: lease.asked,
      message: this.messageOf(lease, instance, position, idleLeftMs, lacks),
      ...(lacks === null ? {} : { lacks }),
    }
  }

  private messageOf(
    lease: Lease,
    instance: Instance | null,
    position: number | null,
    idleLeftMs: number | null,
    lacks: Lacks | null,
  ): string {
    const what = `${lease.variant} ${lease.pool}`
    const pool = this.config.pools[lease.pool]
    const changed = lease.projectChanged ? "\n" + projectChangedWords(lease.id) : ""
    if (lease.state === "queued" && instance?.state === "stopping") {
      const why = instance.cleanupWhy === undefined ? "" : ` That keeps failing (${instance.cleanupWhy}), and is tried again.`
      return `Lease ${lease.id}: your ${what} waits for its earlier containers to close.${why} You will be told when it is ready; do not start one yourself.${changed}`
    }
    if (lease.state === "queued") {
      const most = this.state.limits?.[lease.pool] ?? pool?.maxRunning ?? 0
      const running = this.running(lease.pool)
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
      maxRunning: this.state.limits?.[pool.name] ?? pool.maxRunning,
      waiting: this.queue(pool.name).length,
      idleMs: pool.idleMs,
    }))
  }

  running(pool: string): number {
    return Object.values(this.state.instances).filter((one) => one.pool === pool && RUNNING.includes(one.state)).length
  }

  queue(pool: string): Lease[] {
    return Object.values(this.state.leases)
      .filter((one) => one.pool === pool && one.state === "queued")
      .sort((a, b) => (this.state.full ? askedAt(a) - askedAt(b) : a.createdAt - b.createdAt)) // stable: same-millisecond asks keep their order
  }
}
