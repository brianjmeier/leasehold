// Durable per-owner leases for applications with their own store and resource drivers.
// Derived from Tend's lease transitions. See THIRD_PARTY.md.
import {
  availableSlots,
  hasCapacity,
  leastRecentlyUsed,
  LIVE_WAIT_MS,
  MINUTE,
  ANSWER_WITHIN_MS,
  sparedFor,
} from "leasehold/policy"

export type State<Connect> =
  | {
      readonly kind: "asked"
      readonly building: boolean
      readonly since: number
      readonly lookedAt: number
      readonly toldStuck: boolean
    }
  | {
      readonly kind: "ready"
      readonly connect: Connect
      readonly counted: number | null
    }
  | { readonly kind: "stopped"; readonly unusedFor: number }
  | { readonly kind: "failed"; readonly why: string; readonly resume: boolean }
  | {
      readonly kind: "leaving"
      readonly tried: number
      readonly nextAt: number
      readonly why: string | null
    }

export type Leaving = Extract<State<unknown>, { readonly kind: "leaving" }>

// "gardener" is the original persisted spelling for a supervisor.
export type Asking = {
  readonly who: "holder" | "gardener" | "person"
  readonly for: string
  readonly at: number
}

export type LeaseFields<Connect, Built> = {
  readonly wanted: string
  readonly built: Built | null
  readonly block: number | null
  readonly workdir: string
  readonly envFile: string | null
  readonly usedAt: number
  readonly touchedAt: number
  readonly kept: boolean
  readonly asking: Asking | null
  readonly askedTimes: number
  readonly sparedUntil: number
  readonly state: State<Connect>
}

export type Waits = {
  readonly running: number
  readonly kept: number
  readonly ahead: number
  readonly most: number
}

export type Managed = LeaseFields<unknown, unknown>
type Records<L> = Readonly<Record<string, L>>

export const isBuilding = (lease: Managed): boolean => lease.state.kind === "asked" && lease.state.building
export const isWaiting = <L extends Managed>(
  lease: L,
): lease is L & { readonly state: Extract<State<unknown>, { kind: "asked" }> } =>
  lease.state.kind === "asked" && !lease.state.building
export const sinceOf = (lease: Managed): number =>
  lease.state.kind === "asked" ? lease.state.since : Number.MAX_SAFE_INTEGER

export function capacity<L extends Managed>(
  leases: Records<L>,
  owner: string,
  held: L,
  most: number,
  now: number,
  running: (one: L) => boolean = isRunning,
): Waits {
  let count = 0,
    kept = 0,
    ahead = 0
  for (const [key, one] of Object.entries(leases)) {
    if (key === owner) continue
    if (running(one)) {
      count++
      if (one.kept) kept++
    }
    if (!isWaiting(one) || now - one.state.lookedAt > LIVE_WAIT_MS) continue
    if (sinceOf(one) < sinceOf(held) || (sinceOf(one) === sinceOf(held) && key < owner)) ahead++
  }
  return { running: count, kept, ahead, most }
}

export const isRunning = (one: Managed): boolean => one.state.kind === "ready" || isBuilding(one)
export const hasRoom = (waits: Waits): boolean => hasCapacity(waits.running, waits.ahead, waits.most)
export function freeBlock(
  leases: Records<Managed>,
  owner: string,
  slots: number,
  tried: readonly number[],
): number | null {
  const held = Object.entries(leases).flatMap(([key, one]) => (key === owner || one.block === null ? [] : [one.block]))
  return availableSlots(slots, held, tried)[0] ?? null
}

export function requested<Extra extends object, C, B>(
  before: (Extra & LeaseFields<C, B>) | null,
  fields: Extra,
  ask: { readonly wanted: string; readonly at: number; readonly workdir: string },
  sameSpec: boolean,
): Extra & LeaseFields<C, B> {
  const waiting: State<C> = {
    kind: "asked",
    building: false,
    since: ask.at,
    lookedAt: ask.at,
    toldStuck: false,
  }
  const fresh: Extra & LeaseFields<C, B> = {
    ...fields,
    wanted: ask.wanted,
    built: null,
    block: null,
    workdir: ask.workdir,
    envFile: null,
    usedAt: ask.at,
    touchedAt: ask.at,
    kept: false,
    asking: null,
    askedTimes: 0,
    sparedUntil: 0,
    state: waiting,
  }
  if (before === null) return fresh
  if (before.state.kind === "leaving") return before
  if (before.state.kind === "failed") {
    return {
      ...fresh,
      built: before.state.resume ? before.built : null,
      block: before.block,
      workdir: before.workdir,
      envFile: before.envFile,
      kept: before.kept,
    }
  }
  const same = before.wanted === ask.wanted && sameSpec
  if (same && before.state.kind === "stopped")
    return {
      ...before,
      usedAt: ask.at,
      touchedAt: ask.at,
      asking: null,
      state: waiting,
    }
  if (same) return before
  const state: State<C> = before.state.kind === "asked" ? before.state : waiting
  return {
    ...before,
    ...fields,
    wanted: ask.wanted,
    usedAt: ask.at,
    state,
  }
}

const REMOVE_TRIES = 6
const TRY_LIMIT_MS = 10 * MINUTE
export const waitAfter = (tried: number): number => MINUTE * 2 ** (tried - 1)
export const gaveUp = (state: Leaving): boolean => state.tried >= REMOVE_TRIES && state.why !== null

const LEAVING: Leaving = { kind: "leaving", tried: 0, nextAt: 0, why: null }
export const dueToLeave = (held: Managed, now: number): boolean =>
  held.state.kind === "leaving" && !gaveUp(held.state) && held.state.nextAt <= now
export const released = <L extends Managed>(held: L): L =>
  held.state.kind === "leaving" && held.state.why === null ? held : { ...held, state: LEAVING }
export const claimedToLeave = <L extends Managed>(held: L, now: number): L | null =>
  held.state.kind === "leaving" && dueToLeave(held, now)
    ? { ...held, state: { kind: "leaving", tried: held.state.tried + 1, nextAt: now + TRY_LIMIT_MS, why: null } }
    : null
export const failedRemoval = <L extends Managed>(
  held: L,
  now: number,
  why: string,
): (L & { state: Leaving }) | null => {
  if (held.state.kind !== "leaving") return null
  const state: Leaving = { ...held.state, nextAt: now + waitAfter(held.state.tried), why }
  return { ...held, state }
}

type Open<L> = L & { readonly asking: Asking }
export type Step<L> =
  | { readonly kind: "wait" }
  | { readonly kind: "ask-holder"; readonly holder: L; readonly supervisor: string | null }
  | { readonly kind: "ask-supervisor"; readonly holder: L; readonly supervisor: string }
  | { readonly kind: "spare"; readonly holder: L }
  | { readonly kind: "stuck" }

export function stepFor<L extends Managed>(
  leases: Records<L>,
  waiter: string,
  now: number,
  supervisorOf: (owner: string) => string | null,
): Step<L> {
  const others = Object.entries(leases).filter(([key]) => key !== waiter)
  const open = others.filter((entry): entry is [string, Open<L>] => {
    const one = entry[1]
    if (one.state.kind !== "ready" || !one.asking || one.asking.who === "person") return false
    const asker = leases[one.asking.for]
    return !!asker && isWaiting(asker)
  })
  const late = open.find(([, one]) => now - one.asking.at >= ANSWER_WITHIN_MS)
  if (late) {
    const [key, holder] = late
    const supervisor = holder.asking.who === "holder" ? supervisorOf(key) : null
    return supervisor === null ? { kind: "spare", holder } : { kind: "ask-supervisor", holder, supervisor }
  }
  if (open.length) return { kind: "wait" }
  const askable = others.filter(([, one]) => one.state.kind === "ready" && !one.kept && one.sparedUntil <= now)
  const next = leastRecentlyUsed(
    askable,
    ([, one]) => one.touchedAt,
    ([key]) => key,
  )
  if (next) return { kind: "ask-holder", holder: next[1], supervisor: supervisorOf(next[0]) }
  if (others.some(([, one]) => isBuilding(one))) return { kind: "wait" }
  const state = leases[waiter]?.state
  return state?.kind === "asked" && !state.toldStuck ? { kind: "stuck" } : { kind: "wait" }
}

export type Decision<L> = { readonly step: Step<L>; readonly waiter: L }
export function decide<L extends Managed>(
  leases: Records<L>,
  owner: string,
  now: number,
  idle: number,
  supervisorOf: (key: string) => string | null,
): readonly [Records<L>, Decision<L> | null] {
  const waiter = leases[owner]
  if (!waiter || !isWaiting(waiter)) return [leases, null]
  const step = stepFor(leases, owner, now, supervisorOf)
  const seen = { step, waiter }
  if (step.kind === "wait") return [leases, seen]
  const next = { ...leases }
  if (step.kind === "stuck") {
    for (const [key, one] of Object.entries(leases)) {
      if (one.state.kind === "ready") next[key] = { ...one, asking: { who: "person", for: owner, at: now } }
    }
    next[owner] = { ...waiter, state: { ...waiter.state, toldStuck: true } }
    return [next, seen]
  }
  const key = Object.keys(leases).find((k) => leases[k] === step.holder)!
  const holder = step.holder
  if (step.kind === "spare") {
    next[key] = { ...holder, asking: null, sparedUntil: now + sparedFor(holder.askedTimes, idle) }
  } else if (step.kind === "ask-supervisor") {
    next[key] = { ...holder, asking: { who: "gardener", for: owner, at: now } }
  } else {
    const asked = {
      ...holder,
      asking: { who: "holder" as const, for: owner, at: now },
      askedTimes: holder.askedTimes + 1,
    }
    next[key] = asked
    next[owner] = { ...waiter, state: { ...waiter.state, toldStuck: false } }
    return [next, { step: { ...step, holder: asked }, waiter }]
  }
  return [next, seen]
}
