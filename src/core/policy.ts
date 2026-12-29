// Pure decisions shared by the daemon and hosts that persist their own leases.
export const MINUTE = 60_000
export const LIVE_WAIT_MS = MINUTE
export const ASK_AFTER_MS = 10 * MINUTE
export const ANSWER_WITHIN_MS = 10 * MINUTE
export const SPARED_MS = 30 * MINUTE

export type IdlePolicy = "stop" | "release"

export const idleAction = (policy: IdlePolicy, kept: boolean, unusedFor: number, limit: number): IdlePolicy | null =>
  !kept && unusedFor >= limit ? policy : null

export const availableSlots = (slots: number, occupied: Iterable<number>, tried: readonly number[] = []): number[] => {
  const taken = new Set([...occupied, ...tried])
  return Array.from({ length: slots }, (_, slot) => slot).filter((slot) => !taken.has(slot))
}

// When a machine is too full to start more, as its host sets it.
export type Full = { readonly loadPerCore: number; readonly memoryFreeMb: number }

// What it has too little of then.
export type Lacks = "processor" | "memory"

// The load a machine reports follows what runs there by about a minute, so what started since is
// added to it, and less of it the longer it runs.
const LOAD_FOLLOWS_MS = MINUTE
export const notYetSeen = (runsFor: number): number =>
  runsFor < 0 ? 0 : Math.max(0, 1 - runsFor / LOAD_FOLLOWS_MS)
const EACH_START_ADDS = 2
const EACH_START_TAKES_MB = 512

// Something else can keep a machine full for hours. Whoever it alone held back for this long starts
// all the same, one after the other.
export const WAITS_FOR_ROOM_MS = 5 * MINUTE
export const LATE_ONES_APART_MS = 10_000

export const fullBecause = (
  { load, cores, memoryFreeMb }: { load: number; cores: number; memoryFreeMb: number | null },
  unseen: number,
  full: Full,
): Lacks | null => {
  if (memoryFreeMb !== null && memoryFreeMb - unseen * EACH_START_TAKES_MB < full.memoryFreeMb) return "memory"
  return load + unseen * EACH_START_ADDS >= cores * full.loadPerCore ? "processor" : null
}

export const hasCapacity = (running: number, ahead: number, limit: number): boolean => running + ahead < limit

export const leastRecentlyUsed = <T>(
  holders: readonly T[],
  lastUsed: (holder: T) => number,
  key: (holder: T) => string,
): T | null => [...holders].sort((a, b) => lastUsed(a) - lastUsed(b) || key(a).localeCompare(key(b)))[0] ?? null

export const sparedFor = (times: number, idleLimit: number, interval = SPARED_MS): number =>
  Math.min(idleLimit, interval * 2 ** Math.max(0, times - 1))

export type Sighted = {
  readonly unnamed: Readonly<Record<string, number>>
  readonly due: readonly string[]
}

export const sighted = (
  listed: readonly string[],
  named: ReadonlySet<string>,
  before: Sighted["unnamed"],
  now: number,
  graceMs: number,
): Sighted => {
  const unnamed = Object.fromEntries(
    [...new Set(listed)]
      .filter((id) => !named.has(id))
      .map((id) => [id, Object.hasOwn(before, id) ? before[id]! : now]),
  )
  return { unnamed, due: Object.keys(unnamed).filter((id) => now - unnamed[id]! >= graceMs) }
}
