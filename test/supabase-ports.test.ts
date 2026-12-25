import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import type { Ports } from "../src/system/ports.ts"
import { leaseholds } from "./fixtures/leaseholds.ts"
import { machine, portsOf } from "./fixtures/supabase-machine.ts"

test("a block taken by containers or programs the engine does not know of costs no build", async (t) => {
  const one = leaseholds(t, portsOf(new Map([[35221, "a program"]])))
  one.foreign("another-stack", 35022)
  one.foreign("lh-of-another-home", 35122)
  const { engine, ask, portOf } = one.open("home")
  const lease = await ask("a")
  await engine.drain()
  assert.equal(portOf(lease), 35322)
  assert.deepEqual(one.starts(), [35322])
})

test("a port taken while the build is under way moves the lease to the next block", async (t) => {
  const one = leaseholds(t)
  one.grab(35022)
  const { engine, ask, portOf } = one.open("home")
  const lease = await ask("a")
  await engine.drain()
  assert.equal(portOf(lease), 35122)
  assert.deepEqual(one.starts(), [35022, 35122])
})

test("two Leaseholds on one machine never build in the same block", async (t) => {
  const one = leaseholds(t)
  const [first, second] = [one.open("first"), one.open("second")]
  const [a, b] = [await first.ask("a"), await second.ask("b")]
  await Promise.all([first.engine.drain(), second.engine.drain()])
  assert.deepEqual([first.portOf(a), second.portOf(b)].sort(), [35022, 35122])
  assert.deepEqual(one.starts().sort(), [35022, 35122])
})

test("a stopped lease whose block was taken comes back on another, with its data", async (t) => {
  const one = leaseholds(t)
  const { engine, ask, portOf, pass } = one.open("home")
  const lease = await ask("a")
  await engine.drain()
  const url = new URL(engine.view(engine.lease(lease)).outputs!.DATABASE_URL!)
  await pass(3 * 3_600_000)
  assert.equal(engine.lease(lease).state, "stopped")
  one.grab(35022)
  engine.using(lease)
  await engine.drain()
  assert.equal(portOf(lease), 35122)
  url.port = "35122"
  assert.ok(one.reaches(url.href), "its login still opens the same database")
})

test("a lease that fails to come back holds its slot until its containers are gone", async (t) => {
  const one = leaseholds(t)
  const { engine, ask, portOf, beat, pass, holding } = one.open("home")
  const a = await ask("a")
  await engine.drain()
  await pass(3 * 3_600_000)
  one.failing("status", "stop")
  engine.using(a)
  await engine.drain()
  assert.equal(engine.lease(a).state, "stopped")
  assert.equal(one.running().length, 1)
  assert.equal(holding(), 1, "its containers run, so it holds the slot")
  one.failing()
  const b = await ask("b")
  await engine.drain()
  assert.equal(portOf(b), 35122)
  await beat()
  assert.deepEqual(one.running().map(([, port]) => port), [35122])
  assert.equal(holding(), 1)
  engine.using(a)
  await engine.drain()
  assert.equal(portOf(a), 35022, "it can still come back")
})

test("a lease waiting for its own containers to close does not hold up the others", async (t) => {
  const one = leaseholds(t)
  const { engine, ask, portOf, pass } = one.open("home")
  const a = await ask("a")
  await engine.drain()
  one.failing("stop")
  await pass(3 * 3_600_000)
  assert.equal(engine.using(a).state, "queued")
  const b = await ask("b")
  await engine.drain()
  assert.equal(portOf(b), 35122)
})

test("a lease that waits for its own containers asks nobody to make room", async (t) => {
  const one = leaseholds(t)
  const { engine, ask, beat, pass, holding } = one.open("home")
  const a = await ask("a")
  await engine.drain()
  one.failing("stop")
  await pass(3 * 3_600_000)
  engine.using(a)
  const b = await ask("b")
  await engine.drain()
  engine.limit("supabase", 2)
  for (let i = 0; i < 25; i++) await beat()
  assert.equal(holding(), 2, "the pool is full")
  assert.equal(engine.lease(b).state, "ready")
  assert.equal(engine.lease(b).asked, null)
  // One that could use the room does ask, though it came later.
  const c = await ask("c")
  await beat()
  assert.equal(engine.lease(b).asked?.for, c)
})

test("a cleanup is tried again soon after the clock was set back", async (t) => {
  const one = leaseholds(t)
  const { engine, ask, beat, pass, runner } = one.open("home")
  await ask("a")
  await engine.drain()
  one.failing("stop")
  await pass(3 * 3_600_000)
  one.failing()
  runner.clock -= 365 * 24 * 3_600_000
  await beat()
  await beat()
  assert.deepEqual(one.running(), [])
})

for (const notice of ["the holder's own look", "the beat"])
  test(`a database that died holds its slot until the rest of its stack is gone, noticed by ${notice}`, async (t) => {
    const one = leaseholds(t)
    const { engine, ask, holding, beat } = one.open("home")
    const lease = await ask("a")
    await engine.drain()
    one.loseDatabase(one.running()[0]![0])
    one.failing("stop")
    if (notice === "the beat") await beat()
    else await engine.verified(engine.lease(lease))
    await engine.drain()
    assert.equal(engine.lease(lease).state, "stopped")
    assert.equal(holding(), 1)
    one.failing()
    await beat()
    assert.deepEqual([one.running(), holding()], [[], 0])
  })

// A Leasehold that died in mid-build, and the one that starts after it.
async function cutOff(t: TestContext, others = async (_: ReturnType<ReturnType<typeof leaseholds>["open"]>) => {}) {
  const one = leaseholds(t)
  const before = one.open("home")
  const lease = await before.ask("a")
  await others(before)
  await before.engine.drain()
  const state = structuredClone(before.engine.state)
  state.leases[lease]!.state = "starting"
  state.instances[state.leases[lease]!.instance!]!.state = "starting"
  return { one, lease, state, open: () => one.open("home", state) }
}

for (const [ending, release] of [
  ["whose holder is gone", false],
  ["released before the cleanup", true],
] as const)
  test(`a build cut off by a restart, ${ending}, leaves nothing behind`, async (t) => {
    const { one, lease, state, open } = await cutOff(t)
    if (!release) state.leases[lease] = { ...state.leases[lease]!, holder: { id: "a", pid: 5, label: null } }
    const { engine, runner, beat, holding } = open()
    engine.recover(new Map())
    if (release) engine.release(lease)
    else runner.dead.add(5)
    await engine.drain()
    assert.equal(holding(), 1, "its containers still run")
    await beat()
    await beat()
    assert.equal(engine.lease(lease).state, "released")
    assert.deepEqual([one.running(), one.projects(), holding()], [[], [], 0])
  })

test("a build cut off by a restart and released while it waits for room leaves no volume", async (t) => {
  const { one, lease, open } = await cutOff(t, async (before) => void (await before.ask("b")))
  const { engine, beat } = open()
  engine.recover(new Map())
  engine.limit("supabase", 1)
  await beat()
  assert.equal(engine.lease(lease).state, "queued")
  assert.equal(one.running().length, 1)
  engine.release(lease)
  await engine.drain()
  assert.equal(one.projects().length, 1, "only the other lease's")
})

test("a lease that waits for containers that will not close says so", async (t) => {
  const one = leaseholds(t)
  const { engine, ask, pass } = one.open("home")
  const lease = await ask("a")
  await engine.drain()
  one.failing("stop")
  await pass(3 * 3_600_000)
  const { state, message } = engine.using(lease)
  assert.equal(state, "queued")
  assert.match(message, /earlier containers.*supabase stop failed/)
  assert.doesNotMatch(message, /waits for room/)
})

test("a build cut off by a restart is cleared before its lease starts again", async (t) => {
  const { one, lease, open } = await cutOff(t)
  one.failing("stop")
  const { engine, portOf, beat, holding } = open()
  engine.recover(new Map())
  await beat()
  assert.equal(engine.lease(lease).state, "queued")
  assert.equal(holding(), 1)
  one.failing()
  await beat()
  assert.equal(portOf(lease), 35022)
  assert.equal(holding(), 1)
})

test("with no block free, the lease says which ports are taken and what holds them", async (t) => {
  const everywhere: Ports = { ...portsOf(), portFree: async () => false, portHolder: async () => "node (pid 7)" }
  const one = leaseholds(t, everywhere)
  const { engine, ask } = one.open("home")
  const lease = await ask("a")
  await engine.drain()
  assert.equal(engine.lease(lease).state, "failed")
  assert.match(engine.lease(lease).reason!, /port 35021 is held by node \(pid 7\)/)
  assert.deepEqual(one.starts(), [])
})

test("a build that keeps losing its port names it and the container that holds it", async (t) => {
  const one = leaseholds(t)
  for (const port of [35022, 35122, 35222]) one.grab(port)
  const { engine, ask } = one.open("home")
  const lease = await ask("a")
  await engine.drain()
  assert.match(engine.lease(lease).reason!, /port 35222 is taken/i)
  assert.deepEqual(one.starts(), [35022, 35122, 35222])
  assert.deepEqual(one.running(), [])
})

test("a port that is the same in every block is not worth another build", async (t) => {
  const one = leaseholds(t)
  one.alwaysAsksFor(54399)
  const { engine, ask } = one.open("home")
  const lease = await ask("a")
  await engine.drain()
  assert.match(engine.lease(lease).reason!, /port 54399 is taken/)
  assert.equal(one.starts().length, 1)
})

test("a stack comes back on the block it is given, not on the one its old containers still hold", async (t) => {
  const one = machine(t)
  const stack = await one.stackOf("l-00000001", one.checkoutOf("one"), undefined)
  await one.start(stack)
  stack.slot = 3
  const { outputs } = await one.start(stack)
  assert.equal(new URL(outputs.DATABASE_URL!).port, "35322")
  assert.deepEqual(one.running().map(([, port]) => port), [35322])
})
