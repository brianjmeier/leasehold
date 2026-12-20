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
