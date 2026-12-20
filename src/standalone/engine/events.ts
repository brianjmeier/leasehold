import type { EventKind, LeaseEvent, LeaseView } from "../../contracts/leases.ts"
import type { Lease, State } from "./model.ts"

const MAX_EVENTS = 1_000

export class Journal {
  private readonly waiters = new Set<() => void>()
  private readonly state: State
  private readonly now: () => number

  constructor(state: State, now: () => number) {
    this.state = state
    this.now = now
  }

  emit(lease: Lease, kind: EventKind, message: string): void {
    this.state.seq += 1
    this.state.events.push({
      pool: lease.pool,
      seq: this.state.seq,
      at: this.now(),
      lease: lease.id,
      holder: lease.holder.id,
      kind,
      message,
    })
    if (this.state.events.length > MAX_EVENTS) this.state.events.splice(0, this.state.events.length - MAX_EVENTS)
  }

  wake(): void {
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

  async waitSettled(read: () => LeaseView, timeoutMs: number, signal?: AbortSignal): Promise<LeaseView> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const lease = read()
      if (lease.state !== "queued" && lease.state !== "starting") return lease
      const left = deadline - Date.now()
      if (left <= 0 || signal?.aborted === true) return lease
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
}
