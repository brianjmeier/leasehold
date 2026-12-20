import { test } from "node:test"
import assert from "node:assert/strict"
import {
  capacity,
  requested,
  claimedToLeave,
  failedRemoval,
  dueToLeave,
  released,
  decide,
  type Managed,
} from "../src/core/managed.ts"
import { ANSWER_WITHIN_MS, LIVE_WAIT_MS, MINUTE } from "../src/core/policy.ts"

const ask = (at: number) => requested(null, { tier: "small" }, { wanted: "db", workdir: "tmp", at }, false)

test("only live waiters count and equal timestamps are stable by owner", () => {
  const leases = { a: ask(1), b: ask(1), c: ask(0) }
  assert.equal(capacity(leases, "b", leases.b, 1, 1).ahead, 2)
  assert.equal(capacity(leases, "b", leases.b, 1, LIVE_WAIT_MS + 1).ahead, 1)
})
test("contention escalates to a supervisor before sparing the holder", () => {
  const before: Record<string, Managed> = {
    a: { ...ask(1), state: { kind: "ready", connect: {}, counted: null } },
    b: ask(2),
  }
  const [first, d] = decide(before, "b", 3, 30 * MINUTE, () => "manager")
  assert.equal(d?.step.kind, "ask-holder")
  const [second, e] = decide(first, "b", 3 + ANSWER_WITHIN_MS, 30 * MINUTE, () => "manager")
  assert.equal(e?.step.kind, "ask-supervisor")
  const [third, f] = decide(second, "b", 3 + 2 * ANSWER_WITHIN_MS, 30 * MINUTE, () => "manager")
  assert.equal(f?.step.kind, "spare")
  assert.equal(third.a?.asking, null)
  assert.equal(before.a?.askedTimes, 0)
})
test("a failed removal backs off and retains the lease until it can retry", () => {
  const claimed = claimedToLeave(released(ask(1)), 2)!
  const retry = failedRemoval(claimed, 4, "busy")!
  assert.equal(dueToLeave(retry, 4), false)
  assert.equal(dueToLeave(retry, 4 + MINUTE), true)
})
