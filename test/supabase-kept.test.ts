// How long a database that Leasehold stopped keeps its data.
import assert from "node:assert/strict"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { readState, writeState } from "../src/standalone/runtime.ts"
import { leaseholds } from "./fixtures/leaseholds.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const HOLDERS = ["one with a process", "one its host vouches for", "one nobody vouches for"] as const

// A database of such a holder, stopped after its limit.
async function stopped(t: TestContext, who: (typeof HOLDERS)[number]) {
  const one = leaseholds(t)
  const home = one.open("home")
  const { engine, runner, launch, beat } = home
  const vouch = () => who === "one its host vouches for" && engine.vouch("a")
  const pid = who === "one with a process" ? 5 : null
  const { id } = engine.ask({ ...(await launch("a")), holder: { id: "a", pid, label: null } })
  vouch()
  await engine.drain()
  const lease = engine.lease(id)
  const url = engine.view(lease).outputs!.DATABASE_URL!
  for (const span of [HOUR, HOUR, 10 * MINUTE]) await beat(span)
  assert.equal(lease.state, "stopped", String(lease.reason))
  // Hours go by on a machine that is awake, and a host that runs names its holders all the time.
  const awake = async (span: number, named = true) => {
    for (let left = span; left > 0; left -= HOUR) {
      if (named) vouch()
      await beat(HOUR)
    }
  }
  const kept = () => one.projects().length === 1 && lease.state === "stopped"
  const comesBack = async () => {
    engine.using(id)
    await engine.drain()
    assert.equal(lease.state, "ready", String(lease.reason))
    assert.ok(one.reaches(url))
  }
  return { ...one, ...home, id, lease, url, runner, awake, kept, comesBack, view: () => engine.view(lease) }
}

for (const who of HOLDERS.slice(0, 2))
  test(`a weekend: a stopped database of ${who} keeps its data`, async (t) => {
    const { awake, kept, comesBack, view, holding } = await stopped(t, who)
    assert.match(view().message, /its data .*is kept until you release it or end/)
    await awake(3 * DAY)
    assert.ok(kept())
    assert.equal(holding(), 0, "it takes none of the pool's room")
    assert.match(view().message, /stopped 3 days ago/)
    await comesBack()
    assert.equal(view().stoppedForMs, undefined)
  })

test("a weekend: the data of one nobody vouches for is kept for a day, and it says until when", async (t) => {
  const { awake, kept, view, lease, projects } = await stopped(t, "one nobody vouches for")
  assert.match(view().message, /its data .*is deleted in 24 h unless you ask for it again/)
  await awake(20 * HOUR)
  assert.ok(kept())
  assert.match(view().message, /is deleted in 4 h unless/)
  await awake(5 * HOUR)
  assert.equal(lease.state, "released")
  assert.deepEqual(projects(), [])
})

for (const who of HOLDERS)
  test(`a two-week absence: a machine that was off keeps the data of ${who}`, async (t) => {
    const { engine, open, root, runner, id, url, reaches, awake } = await stopped(t, who)
    // Its host had said nothing for a while already, and the absence does not add to that.
    const before = who === "one its host vouches for" ? 20 * DAY : HOUR
    await awake(before, false)
    writeState(join(root, "state.json"), engine.state)
    const again = open("home", readState(join(root, "state.json")))
    again.runner.clock = runner.clock + 14 * DAY
    again.engine.recover(new Map())
    // Leasehold looks before the host has said a word, and for some hours after.
    for (let i = 0; i < 6; i++) await again.beat(HOUR)
    const lease = again.engine.lease(id)
    assert.equal(lease.state, "stopped", String(lease.reason))
    assert.ok(again.engine.view(lease).stoppedForMs! >= before + 14 * DAY)
    again.engine.using(id)
    await again.engine.drain()
    assert.ok(reaches(url))
  })

for (const [how, ends] of [
  ["exited", (runner: Runner) => void runner.dead.add(5)],
  ["exited, and another process has its id", (runner: Runner) => void runner.reused.set(5, "another")],
] as const)
  test(`a holder that ends meanwhile: its process ${how}`, async (t) => {
    const { engine, open, root, runner, id, awake, projects, kept } = await stopped(t, "one with a process")
    await awake(2 * DAY)
    assert.ok(kept())
    writeState(join(root, "state.json"), engine.state)
    const again = open("home", readState(join(root, "state.json")))
    again.runner.clock = runner.clock + 14 * DAY
    ends(again.runner)
    again.engine.recover(new Map())
    await again.beat(HOUR)
    assert.equal(again.engine.lease(id).state, "released")
    assert.match(again.engine.lease(id).reason!, /its holder \(pid 5\) exited/)
    assert.deepEqual(projects(), [])
  })

test("a holder that ends meanwhile: its host says so", async (t) => {
  const { engine, awake, projects, kept } = await stopped(t, "one its host vouches for")
  await awake(2 * DAY)
  assert.ok(kept())
  engine.releaseHolder("a", "its agent ended")
  await engine.drain()
  assert.deepEqual(projects(), [])
})

test("a host that runs and does not name a holder for thirty days has forgotten it", async (t) => {
  const { awake, kept, lease, projects, view } = await stopped(t, "one its host vouches for")
  await awake(29 * DAY, false)
  assert.ok(kept())
  await awake(HOUR)
  await awake(29 * DAY, false)
  assert.ok(kept(), "one word starts the thirty days anew")
  assert.doesNotMatch(view().message, /is deleted in/)
  await awake(2 * DAY, false)
  assert.equal(lease.state, "released")
  assert.match(lease.reason!, /its host has not named its holder for 30 days/)
  assert.deepEqual(projects(), [])
})

test("a process that cannot be told from the first is not taken for gone", async (t) => {
  const { runner, awake, kept } = await stopped(t, "one with a process")
  runner.processes = async () => new Map()
  await awake(2 * DAY)
  assert.ok(kept())
})

test("a stopped database says how long it has been stopped and what it takes on disk", async (t) => {
  const { view, awake } = await stopped(t, "one with a process")
  assert.equal(view().diskMb, 45)
  assert.match(view().message, /its data \(45 MB\) is kept/)
  await awake(5 * HOUR)
  assert.equal(view().stoppedForMs, 5 * HOUR)
})

for (const how of ["fails", "hangs"] as const)
  test(`a size reading that ${how} does not keep a database from being stopped`, async (t) => {
    const one = leaseholds(t)
    const { engine, ask, beat, holding } = one.open("home")
    const lease = engine.lease(await ask("a"))
    await engine.drain()
    one.sizeReading(how)
    const from = performance.now()
    for (const span of [HOUR, HOUR, 10 * MINUTE]) await beat(span)
    assert.deepEqual([lease.state, one.running(), holding()], ["stopped", [], 0])
    assert.ok(performance.now() - from < 10_000, "nor for long")
    assert.equal(engine.view(lease).diskMb, undefined)
    assert.match(engine.view(lease).message, /its data is deleted in/)
  })

type Runner = ReturnType<ReturnType<typeof leaseholds>["open"]>["runner"]
