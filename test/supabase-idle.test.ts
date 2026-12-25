import assert from "node:assert/strict"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { readState, writeState } from "../src/standalone/runtime.ts"
import { leaseholds } from "./fixtures/leaseholds.ts"

const MINUTE = 60_000
const LIMIT = 2 * 60 * MINUTE

// A ready lease nobody uses.
async function leased(t: TestContext) {
  const one = leaseholds(t)
  const home = one.open("home")
  const id = await home.ask("a")
  await home.engine.drain()
  assert.equal(home.engine.lease(id).state, "ready", String(home.engine.lease(id).reason))
  await home.beat(MINUTE)
  return { ...one, ...home, id, state: () => home.engine.lease(id).state }
}

test("a holder that works again after it was asked keeps its database", async (t) => {
  const { state, engine, id, ask, beat, counts } = await leased(t)
  engine.limit("supabase", 1)
  for (let i = 0; i < 11; i++) await beat(MINUTE)
  const waiter = await ask("b")
  await beat(MINUTE)
  assert.equal(engine.lease(id).asked?.for, waiter)
  counts(100, 1)
  for (let i = 0; i < 12; i++) await beat(MINUTE)
  assert.equal(state(), "ready")
  assert.equal(engine.lease(id).asked, null)
})

test("time the machine slept, and a clock that jumps, are nobody's idle time", async (t) => {
  const { state, beat, pass, runner } = await leased(t)
  await beat(8 * LIMIT)
  assert.equal(state(), "ready")
  // Set back by a year, the clock must not stop the limit either.
  runner.clock -= 365 * 24 * 60 * MINUTE
  await beat(MINUTE)
  await pass(LIMIT)
  assert.equal(state(), "stopped")
})

test("time Leasehold itself was not running is nobody's idle time", async (t) => {
  const { root, engine, open, id, runner, pass } = await leased(t)
  await pass(LIMIT / 4)
  const saved = join(root, "state.json")
  const reopened = async (state: typeof engine.state) => {
    writeState(saved, state)
    const again = open("home", readState(saved))
    again.runner.clock = runner.clock + 8 * LIMIT
    again.engine.recover(new Map())
    await again.beat(MINUTE)
    return { ...again, idle: () => again.runner.clock - again.engine.lease(id).usedAt }
  }
  const again = await reopened(engine.state)
  assert.equal(again.engine.lease(id).state, "ready")
  assert.ok(again.idle() >= LIMIT / 4, "what it had been idle before still counts")
  // Saved by the version before, which kept no time of its last beat.
  const { beatAt: _, ...older } = structuredClone(engine.state)
  const upgraded = await reopened(older)
  assert.equal(upgraded.engine.lease(id).state, "ready")
})
