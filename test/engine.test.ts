import { withCommands } from "../src/supervised/commands.ts"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { openPools } from "../src/standalone/runtime.ts"

import { parseConfig } from "../src/standalone/config.ts"
import {
  instancePrefix,
  emptyState,
  Engine,
  guardCommand,
  type Instance,
} from "../src/standalone/engine/index.ts"
import { fake, pass, settle } from "./fixtures/runner.ts"

const MIN = 60_000

const setup = (pools: Record<string, unknown>, top: Record<string, unknown> = {}) => {
  const config = parseConfig({ builtins: false, sweepGraceMs: 0, ...top, pools }, "/tmp/lh")
  const runner = fake()
  const engine = new Engine(config, emptyState(), runner, () => undefined)
  return { engine, runner, config }
}

const proc = (extra: Record<string, unknown> = {}) => ({
  maxRunning: 1,
  idleMs: 10 * MIN,
  basePort: 5000,
  variants: { one: { start: ["server", "{port}"], outputs: { URL: "http://127.0.0.1:{port}" } } },
  ...extra,
})

const holder = (id: string, pid: number | null = null) => ({ id, pid, label: null })

describe("asking", () => {
  test("a lease starts, becomes ready with its outputs, and asking again returns it", async () => {
    const { engine } = setup({ web: proc() })
    const first = engine.ask({ pool: "web", holder: holder("a") })
    assert.equal(first.state, "starting")
    await settle()
    const ready = engine.view(engine.lease(first.id))
    assert.equal(ready.state, "ready")
    assert.deepEqual(ready.outputs, { URL: "http://127.0.0.1:5000" })
    assert.match(ready.message, /URL=http:\/\/127.0.0.1:5000/)
    assert.equal(engine.ask({ pool: "web", holder: holder("a") }).id, first.id)
  })

  test("a full pool queues in order and admits when one is released", async () => {
    const { engine } = setup({ web: proc() })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    const b = engine.ask({ pool: "web", holder: holder("b") })
    const c = engine.ask({ pool: "web", holder: holder("c") })
    await settle()
    assert.equal(engine.view(engine.lease(b.id)).position, 1)
    assert.equal(engine.view(engine.lease(c.id)).position, 2)
    engine.release(a.id)
    await settle()
    await settle()
    assert.equal(engine.lease(b.id).state, "ready")
    assert.equal(engine.lease(c.id).state, "queued")
  })

  test("an unknown pool or variant is refused with what exists", () => {
    const { engine } = setup({ web: proc() })
    assert.throws(() => engine.ask({ pool: "db", holder: holder("a") }), /pools here: web/)
    assert.throws(() => engine.ask({ pool: "web", variant: "two", holder: holder("a") }), /it has one/)
  })

  test("a busy port moves the instance to the next free slot", async () => {
    const { engine, runner } = setup({ web: proc({ maxRunning: 2 }) })
    runner.busy.add(5000)
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    assert.equal(engine.view(engine.lease(a.id)).port, 5001)
  })

  test("a placeholder nothing fills fails the lease and says which", async () => {
    const { engine } = setup({ web: proc({ variants: { one: { start: ["{nowhere}"] } } }) })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    assert.equal(engine.lease(a.id).state, "failed")
    assert.match(engine.lease(a.id).reason ?? "", /\{nowhere\}/)
  })
})

describe("taking back", () => {
  test("an idle lease is released and its instance stopped", async () => {
    const { engine, runner } = setup({ web: proc() })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    await pass(engine, runner, 21 * MIN)
    await settle()
    assert.equal(engine.lease(a.id).state, "released")
    assert.match(engine.lease(a.id).reason ?? "", /unused for 20 min, and it did not answer within 10 min/)
    assert.equal(runner.stopped.length, 1)
  })

  test("a kept lease is not reclaimed for idling", async () => {
    const { engine, runner } = setup({ web: proc() })
    const a = engine.ask({ pool: "web", holder: holder("a"), keep: true })
    await settle()
    await pass(engine, runner, 60 * MIN)
    assert.equal(engine.lease(a.id).state, "ready")
  })

  test("activity that changes counts as use; numbers above zero do too", async () => {
    const { engine, runner } = setup({ web: proc({ variants: { one: { start: ["s"], activity: { command: "x" } } } }) })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    runner.activitySeen = "p1"
    await engine.tick()
    runner.clock += 6 * MIN
    runner.activitySeen = "p1|p2"
    await engine.tick()
    await pass(engine, runner, 6 * MIN)
    assert.equal(engine.lease(a.id).state, "ready", "used 6 min ago")
    runner.activitySeen = "3"
    await pass(engine, runner, 9 * MIN)
    assert.equal(engine.lease(a.id).state, "ready", "a count above zero is use")
    runner.activitySeen = "0"
    await pass(engine, runner, 21 * MIN)
    assert.equal(engine.lease(a.id).state, "released")
  })

  test("a night's sleep is neither idle time nor time a holder had to answer", async () => {
    const { engine, runner } = setup({ web: proc({ idleMs: 60 * MIN, contention: { askAfterMs: 5 * MIN } }) })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    await pass(engine, runner, 6 * MIN)
    engine.ask({ pool: "web", holder: holder("b") })
    await pass(engine, runner, 2 * MIN)
    assert.notEqual(engine.lease(a.id).asked, null)
    runner.clock += 8 * 60 * MIN
    await engine.tick()
    assert.equal(engine.lease(a.id).state, "ready")
    await pass(engine, runner, 9 * MIN)
    assert.match(engine.lease(a.id).reason ?? "", /did not answer/)
  })

  test("browsers that never answer do not hold a pool for ever", async () => {
    const runner = fake()
    const engine = new Engine(parseConfig({}, "/tmp/lh"), emptyState(), runner, () => undefined)
    const ask = (id: string) => engine.ask({ pool: "chrome", holder: holder(id) }).id
    const held = Array.from({ length: engine.pool("chrome").maxRunning }, (_, i) => ask("h" + i))
    await settle()
    const waiter = ask("w")
    await pass(engine, runner, 21 * MIN)
    await settle()
    assert.equal(engine.lease(waiter).state, "ready", "one was asked after ten minutes and did not answer")
    await pass(engine, runner, 10 * MIN)
    assert.deepEqual(new Set(held.map((id) => engine.lease(id).state)), new Set(["released"]))
  })

  test("only one holder is asked to make room for the one who waits", async () => {
    const { engine, runner } = setup({ web: proc({ maxRunning: 3, idleMs: 60 * MIN }) })
    const held = ["a", "b", "c"].map((id) => engine.ask({ pool: "web", holder: holder(id) }).id)
    await settle()
    engine.ask({ pool: "web", holder: holder("w") })
    const asked = () => engine.state.events.filter((one) => one.kind === "asked").length
    await pass(engine, runner, 15 * MIN)
    assert.equal(asked(), 1)
    await pass(engine, runner, 6 * MIN)
    await settle()
    assert.equal(held.filter((id) => engine.lease(id).state === "released").length, 1)
    assert.equal(asked(), 1, "nor is the next one while that room comes free")
  })

  test("a pool that spares whoever does not answer one who waits still ends idle leases", async () => {
    const { engine, runner } = setup({
      web: proc({ idleMs: 30 * MIN, contention: { unanswered: "spare", spareMs: 5 * MIN } }),
    })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    const b = engine.ask({ pool: "web", holder: holder("b") })
    await pass(engine, runner, 21 * MIN)
    assert.deepEqual([engine.lease(a.id).state, engine.lease(b.id).state], ["ready", "queued"], "spared")
    engine.release(b.id)
    await pass(engine, runner, 20 * MIN)
    assert.match(engine.lease(a.id).reason ?? "", /unused for/)
  })

  test("a beat that takes long is not time asleep", async () => {
    const { engine, runner } = setup({
      web: proc({ idleMs: 15 * MIN, variants: { one: { start: ["s"], activity: { command: "x" } } } }),
    })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    let finish!: (seen: string) => void
    runner.activity = () => new Promise((resolve) => (finish = resolve))
    // The timer goes on while a look inside takes sixteen minutes.
    const slow = [engine.tick()]
    for (let i = 0; i < 16; i++) {
      runner.clock += MIN
      slow.push(engine.tick())
    }
    finish("p1")
    await Promise.all(slow)
    runner.activity = async () => "p1"
    await engine.tick()
    assert.notEqual(engine.lease(a.id).asked, null, "asked after sixteen minutes awake")
  })

  test("a holder spared before the clock was set back is asked again in time", async () => {
    const { engine, runner } = setup({ web: proc({ idleMs: 600 * MIN }) })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    engine.ask({ pool: "web", holder: holder("b") })
    await pass(engine, runner, 11 * MIN)
    assert.notEqual(engine.lease(a.id).asked, null)
    engine.using(a.id)
    runner.clock -= 365 * 24 * 60 * MIN
    await engine.tick()
    await pass(engine, runner, 31 * MIN)
    assert.notEqual(engine.lease(a.id).asked, null, "spared for half an hour, not for a year")
  })

  test("a holder that exits loses its leases", async () => {
    const { engine, runner } = setup({ web: proc() })
    const a = engine.ask({ pool: "web", holder: holder("a", 4242) })
    await settle()
    runner.dead.add(4242)
    await engine.tick()
    assert.equal(engine.lease(a.id).state, "released")
    assert.match(engine.lease(a.id).reason ?? "", /pid 4242/)
  })

  test("an instance over its memory cap is killed and its holders told", async () => {
    const { engine, runner } = setup({ web: proc({ maxMemoryMb: 100 }) })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    runner.rss.set(engine.lease(a.id).instance as string, 300)
    await engine.tick()
    assert.equal(engine.lease(a.id).state, "failed")
    assert.match(engine.lease(a.id).reason ?? "", /300 MB, over the web pool's 100 MB cap/)
    assert.ok(engine.state.events.some((one) => one.kind === "killed" && one.lease === a.id))
  })

  test("an instance that exits on its own fails its lease", async () => {
    const { engine, runner } = setup({ web: proc() })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    runner.gone.add(engine.lease(a.id).instance as string)
    await engine.tick()
    assert.equal(engine.lease(a.id).state, "failed")
  })

  test("a holder letting go while it starts leaves nothing running", async () => {
    const { engine, runner } = setup({ web: proc() })
    runner.manual = true
    const a = engine.ask({ pool: "web", holder: holder("a") })
    const instance = engine.lease(a.id).instance as string
    await settle()
    engine.release(a.id)
    runner.pending.get(instance)?.({ kind: "started", pgid: 77, boot: "boot-1" })
    await settle()
    assert.deepEqual(runner.stopped, [instance])
  })
})

test("the timer goes on while a look inside takes long", async () => {
  const home = mkdtempSync(join(tmpdir(), "lh-timer-"))
  const web = proc({ variants: { one: { start: ["s"], activity: { command: "x" } } } })
  const config = parseConfig({ tickMs: 50, builtins: false, pools: { web } }, home)
  const runner = fake()
  let finish!: (seen: string) => void
  runner.activity = () => new Promise((resolve) => (finish = resolve))
  const pools = await openPools(config, runner)
  try {
    pools.engine.ask({ pool: "web", holder: holder("a") })
    await delay(200)
    runner.clock += MIN
    await delay(200)
    assert.equal(pools.engine.state.beatAt, runner.clock)
  } finally {
    finish("p1")
    await pools.close()
    rmSync(home, { recursive: true, force: true })
  }
})

describe("idle policy stop", () => {
  test("an idle lease is stopped with its workdir kept, and using brings it back in the same workdir", async () => {
    const { engine, runner } = setup({ db: proc({ idlePolicy: "stop" }) })
    const a = engine.ask({ pool: "db", holder: holder("a") })
    await settle()
    const first = engine.state.instances[engine.lease(a.id).instance as string] as Instance
    assert.equal(first.workdir, `/tmp/lh/leases/${a.id}`)
    await pass(engine, runner, 21 * MIN)
    await settle()
    assert.equal(engine.lease(a.id).state, "stopped")
    assert.ok(!runner.dirs.includes(first.workdir), "the data stays")
    assert.equal(engine.pools()[0]?.running, 0, "a stopped lease holds no room")
    engine.using(a.id)
    await settle()
    const again = engine.state.instances[engine.lease(a.id).instance as string] as Instance
    assert.equal(engine.lease(a.id).state, "ready")
    assert.equal(again.workdir, first.workdir)
    engine.release(a.id)
    await settle()
    assert.ok(runner.dirs.includes(first.workdir), "releasing removes the data")
  })
})

describe("contention", () => {
  test("a waiter makes the least recently used holder be asked, and no answer releases it", async () => {
    const { engine, runner } = setup({
      web: proc({ maxRunning: 2, idleMs: 120 * MIN, contention: { askAfterMs: 5 * MIN, answerWithinMs: 10 * MIN } }),
    })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    await pass(engine, runner, MIN)
    const b = engine.ask({ pool: "web", holder: holder("b") })
    await settle()
    await pass(engine, runner, 6 * MIN)
    const c = engine.ask({ pool: "web", holder: holder("c") })
    await engine.tick()
    assert.equal(engine.lease(a.id).asked?.for, c.id)
    assert.equal(engine.lease(b.id).asked, null)
    assert.match(engine.view(engine.lease(a.id)).message, /Someone is waiting/)
    await pass(engine, runner, 11 * MIN)
    await settle()
    await settle()
    assert.equal(engine.lease(a.id).state, "released")
    assert.equal(engine.lease(c.id).state, "ready")
  })

  test("answering with using spares the holder and asks the next one", async () => {
    const { engine, runner } = setup({
      web: proc({
        maxRunning: 2,
        idleMs: 120 * MIN,
        contention: { askAfterMs: 5 * MIN, answerWithinMs: 10 * MIN, spareMs: 30 * MIN },
      }),
    })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    await pass(engine, runner, MIN)
    const b = engine.ask({ pool: "web", holder: holder("b") })
    await settle()
    await pass(engine, runner, 6 * MIN)
    engine.ask({ pool: "web", holder: holder("c") })
    await engine.tick()
    engine.using(a.id)
    assert.equal(engine.lease(a.id).asked, null)
    await engine.tick()
    assert.notEqual(engine.lease(b.id).asked, null)
  })
})

describe("shared pools", () => {
  test("leases of one variant share an instance, which stops once the last lets go", async () => {
    const { engine, runner } = setup({ stack: proc({ mode: "shared", maxRunning: 1 }) })
    const a = engine.ask({ pool: "stack", holder: holder("a") })
    await settle()
    const b = engine.ask({ pool: "stack", holder: holder("b") })
    assert.equal(b.state, "ready")
    assert.equal(engine.lease(a.id).instance, engine.lease(b.id).instance)
    engine.release(a.id)
    await settle()
    assert.equal(runner.stopped.length, 0)
    engine.release(b.id)
    await settle()
    assert.equal(runner.stopped.length, 1)
  })
})

describe("recovery and sweeping", () => {
  test("a restart requeues what was starting and fails what died while down", async () => {
    const { engine, runner, config } = setup({ web: proc({ maxRunning: 2 }) })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    runner.manual = true
    const b = engine.ask({ pool: "web", holder: holder("b") })
    runner.gone.add(engine.lease(a.id).instance as string)
    runner.manual = false
    const again = new Engine(config, engine.state, runner, () => undefined)
    again.recover(runner.marks)
    await settle()
    assert.equal(again.lease(a.id).state, "failed")
    assert.equal(again.lease(b.id).state, "ready", "requeued and started afresh")
  })

  test("marked processes no instance owns are killed once their grace runs out", async () => {
    const { engine, runner, config } = setup({ web: proc() }, { sweepGraceMs: MIN })
    const a = engine.ask({ pool: "web", holder: holder("a") })
    await settle()
    runner.marks.set(engine.lease(a.id).instance as string, [11])
    const orphan = instancePrefix(config.home, "web") + "-abcd1234"
    runner.marks.set(orphan, [12])
    runner.marks.set(instancePrefix("/another/home", "web") + "-abcd1234", [13])
    assert.deepEqual(await engine.sweep(), [])
    runner.clock += 2 * MIN
    assert.deepEqual(await engine.sweep(), [orphan])
    assert.deepEqual(runner.kills, [[12]])
  })
})

describe("guard", () => {
  const config = parseConfig({}, "/tmp/lh")
  const refused = (command: string): boolean => guardCommand(config, command) !== null

  test("direct browser launches are refused with the way to lease one", () => {
    assert.ok(refused("google-chrome --headless=new --remote-debugging-port=9222"))
    assert.ok(refused("/usr/bin/chromium --headless about:blank"))
    assert.ok(refused("cd app && chromium-browser https://example.com"))
    assert.ok(refused("npx playwright open https://example.com"))
    assert.ok(refused("agent-browser open https://example.com"))
    assert.match(guardCommand(config, "chromium --headless")?.say ?? "", /lease tool/)
  })

  test("reading, testing and leasing are left alone", () => {
    assert.ok(!refused("ls ~/.cache/chrome"))
    assert.ok(!refused("chromium --version"))
    assert.ok(!refused("npx playwright test"))
    assert.ok(!refused("grep -r chrome src/"))
    assert.ok(!refused("agent-browser --cdp 19222 open https://example.com"))
    assert.ok(refused("leasehold lease chrome && chromium --headless"))
  })
})

test("concurrent launches do not reserve the same fallback port", async () => {
  const { engine, runner } = setup({ web: proc({ maxRunning: 2 }) })
  runner.busy.add(5000)
  engine.ask({ pool: "web", holder: holder("a") })
  engine.ask({ pool: "web", holder: holder("b") })
  await settle()
  assert.deepEqual(
    engine
      .list()
      .map((view) => view.port)
      .sort(),
    [5001, 5002],
  )
})

test("resuming during teardown never deletes an active workdir", async () => {
  const { engine, runner } = setup({ db: proc({ maxRunning: 2, idlePolicy: "stop" }) })
  const a = engine.ask({ pool: "db", holder: holder("a") })
  await settle()
  let finish!: () => void
  runner.stop = () =>
    new Promise((resolve) => {
      finish = resolve
    })
  await pass(engine, runner, 21 * MIN)
  assert.equal(engine.using(a.id).state, "queued")
  finish()
  await settle()
  assert.equal(engine.lease(a.id).state, "ready")
  assert.deepEqual(runner.dirs, [])
})

test("a lease cannot report ready if its env file failed", async () => {
  const { engine, runner } = setup({ db: proc() })
  runner.writeEnv = async () => "permission denied"
  const a = engine.ask({ pool: "db", holder: holder("a"), envFile: "/tmp/.env" })
  await settle()
  assert.equal(engine.lease(a.id).state, "failed")
  assert.match(engine.lease(a.id).reason!, /permission denied/)
  assert.equal(runner.stopped.length, 1)
})

test("recovery adopts only verified groups, even when a saved process ID is alive", async () => {
  const { engine, runner, config } = setup({ web: proc({ maxRunning: 3 }) })
  const [a, b, c] = ["a", "b", "c"].map((id) => engine.ask({ pool: "web", holder: holder(id) }))
  await settle()
  const kept = engine.instanceOf(engine.lease(a!.id))!
  const stale = engine.instanceOf(engine.lease(b!.id))!
  const leaving = engine.instanceOf(engine.lease(c!.id))!
  leaving.state = "stopping"
  engine.lease(c!.id).state = "released"
  runner.marks.set(kept.id, [kept.pgid!])
  runner.marks.set("another-process", [stale.pgid!, leaving.pgid!])
  engine.recover(runner.marks)
  assert.equal(engine.lease(a!.id).state, "ready")
  assert.equal(engine.lease(b!.id).state, "failed")
  assert.equal(stale.pgid, null)
  assert.equal(leaving.pgid, null)
  assert.deepEqual(runner.kills, [])
})

describe("a full machine", () => {
  const ROOMY = { load: 0, cores: 8, memoryFreeMb: 32_000 }
  const BUSY = { ...ROOMY, load: 16 }
  const two = (extra: Record<string, unknown> = {}) => {
    const made = setup({ web: proc({ maxRunning: 4, ...extra }), tests: proc({ maxRunning: 4, basePort: 6000 }) })
    made.engine.full({ loadPerCore: 2, memoryFreeMb: 4_000 })
    const ask = (pool: string, who: string) => {
      made.runner.clock += 1_000
      return engine.ask({ pool, holder: holder(who) }).id
    }
    const { engine } = made
    const states = async (...ids: string[]) => {
      await settle()
      return ids.map((id) => engine.lease(id).state)
    }
    return { ...made, ask, states }
  }

  test("starts nothing more of any kind, and goes on in the order asked, one until its load shows", async () => {
    const { engine, runner, ask, states } = two()
    runner.has = BUSY
    const tests = ask("tests", "a")
    const web = ask("web", "b")
    assert.match(engine.view(engine.lease(web)).message, /too little of its processor free/)
    assert.equal(engine.view(engine.lease(web)).lacks, "processor")
    await pass(engine, runner, MIN)
    assert.deepEqual(await states(tests, web), ["queued", "queued"])
    runner.has = { ...BUSY, load: 15 }
    await engine.tick()
    assert.deepEqual(await states(tests, web), ["ready", "queued"])
    await pass(engine, runner, MIN)
    assert.deepEqual(await states(tests, web), ["ready", "ready"])
  })

  test("a start counts for less the more of it the load shows", async () => {
    const { engine, runner, ask, states } = two()
    runner.has = { ...BUSY, load: 15 }
    const first = ask("tests", "a")
    const second = ask("web", "b")
    assert.deepEqual(await states(first, second), ["ready", "queued"])
    runner.clock += 20_000
    await engine.tick()
    assert.deepEqual(await states(second), ["queued"])
    runner.clock += 15_000
    await engine.tick()
    assert.deepEqual(await states(second), ["ready"])
  })

  test("waits for memory too, and where the system does not say what is free only the processor counts", async () => {
    const { engine, runner, ask, states } = two()
    runner.has = { ...ROOMY, memoryFreeMb: 3_999 }
    const web = ask("web", "a")
    assert.match(engine.view(engine.lease(web)).message, /too little memory free/)
    assert.equal(engine.view(engine.lease(web)).lacks, "memory")
    assert.deepEqual(await states(web), ["queued"])
    runner.has = { ...ROOMY, memoryFreeMb: null }
    await engine.tick()
    assert.deepEqual(await states(web), ["ready"])
  })

  test("that something else keeps full holds nobody for longer than five minutes", async () => {
    const { engine, runner, ask, states } = two()
    runner.has = BUSY
    const web = ask("web", "a")
    const tests = ask("tests", "b")
    await pass(engine, runner, 4 * MIN)
    assert.deepEqual(await states(web, tests), ["queued", "queued"])
    await pass(engine, runner, 2 * MIN)
    assert.deepEqual(await states(web, tests), ["ready", "queued"])
    runner.clock += 10_000
    await engine.tick()
    assert.deepEqual(await states(web, tests), ["ready", "ready"])
  })

  test("is one line for all kinds, also for one that asks later or comes back", async () => {
    const { engine, runner, ask, states } = two({ idlePolicy: "stop" })
    const old = ask("web", "old")
    await settle()
    await pass(engine, runner, 21 * MIN)
    runner.has = BUSY
    const first = ask("tests", "a")
    const second = ask("web", "b")
    const third = ask("tests", "c")
    engine.using(old)
    runner.has = { ...BUSY, load: 13 }
    const fourth = ask("web", "d")
    assert.deepEqual(await states(first, second, third, old, fourth), ["ready", "ready", "queued", "queued", "queued"])
  })

  test("is still full after a restart of Leasehold", async () => {
    const { engine, runner, config, ask } = two()
    runner.has = BUSY
    const ids = [ask("tests", "a"), ask("web", "b")]
    const again = new Engine(config, JSON.parse(JSON.stringify(engine.state)), runner, () => undefined)
    again.recover(new Map())
    await settle()
    assert.deepEqual(
      ids.map((id) => again.lease(id).state),
      ["queued", "queued"],
    )
  })

  test("does not count the time a lease waited for its own kind", async () => {
    const { engine, runner, ask, states } = two({ maxRunning: 1, idleMs: 60 * MIN })
    const first = ask("web", "a")
    const second = ask("web", "b")
    await pass(engine, runner, 6 * MIN)
    runner.has = BUSY
    engine.release(first)
    assert.deepEqual(await states(second), ["queued"])
  })

  test("with little memory left lets one start, not all", async () => {
    const { engine, runner, ask, states } = two()
    runner.has = { ...ROOMY, memoryFreeMb: 3_999 }
    const ids = [ask("web", "a"), ask("web", "b"), ask("tests", "c")]
    runner.has = { ...ROOMY, memoryFreeMb: 4_000 }
    await engine.tick()
    assert.deepEqual(await states(...ids), ["ready", "queued", "queued"])
  })

  test("holds nobody longer because its clock was set back", async () => {
    const { engine, runner, ask, states } = two()
    runner.has = BUSY
    const web = ask("web", "a")
    runner.clock -= 60 * MIN
    await pass(engine, runner, 7 * MIN)
    assert.deepEqual(await states(web), ["ready"])
  })

  test("with room again keeps to what each kind may run", async () => {
    const { engine, runner, ask, states } = two({ maxRunning: 1 })
    const first = ask("web", "a")
    const second = ask("web", "b")
    runner.has = BUSY
    assert.match(engine.view(engine.lease(second)).message, /1 of 1 running/)
    assert.equal("lacks" in engine.view(engine.lease(second)), false)
    await pass(engine, runner, 6 * MIN)
    assert.deepEqual(await states(first, second), ["ready", "queued"])
  })

  test("lets one that was stopped wait like a new one, and ends nothing that runs", async () => {
    const { engine, runner, ask, states } = two({ idlePolicy: "stop" })
    const kept = ask("tests", "b")
    const web = ask("web", "a")
    await settle()
    await pass(engine, runner, 21 * MIN)
    assert.deepEqual(await states(web), ["stopped"])
    engine.using(kept)
    runner.has = BUSY
    engine.using(web)
    assert.deepEqual(await states(web), ["queued"])
    await pass(engine, runner, 6 * MIN)
    assert.deepEqual(await states(web), ["ready"])
  })

  test("counts a wait from its own start, not from an earlier one", async () => {
    const { engine, runner, ask, states } = two({ idlePolicy: "stop" })
    runner.has = BUSY
    const web = ask("web", "a")
    engine.full(null)
    await engine.tick()
    assert.deepEqual(await states(web), ["ready"])
    await pass(engine, runner, 21 * MIN)
    engine.full({ loadPerCore: 2, memoryFreeMb: 4_000 })
    const later = ask("web", "b")
    runner.clock += 1_000
    engine.using(web)
    assert.deepEqual(await states(later, web), ["queued", "queued"])
    assert.match(engine.view(engine.lease(web)).message, /you are number 2 in line/)
  })

  test("lets late ones start although the clock was set back after the last start", async () => {
    const { engine, runner, ask, states } = two()
    ask("tests", "a")
    await settle()
    runner.clock -= 60 * MIN
    runner.has = BUSY
    const web = ask("web", "b")
    await pass(engine, runner, 7 * MIN)
    assert.deepEqual(await states(web), ["ready"])
  })

  test("holds nobody back where the host sets no limit, or takes it away", async () => {
    const { engine, runner, ask, states } = two()
    runner.has = { load: 500, cores: 1, memoryFreeMb: 0 }
    const web = ask("web", "a")
    assert.deepEqual(await states(web), ["queued"])
    engine.full(null)
    await engine.tick()
    assert.deepEqual(await states(web), ["ready"])
  })
})

test("a lease that is asked for again takes what one may take now", async () => {
  const { engine } = setup({ web: proc() })
  const ask = (cores?: number) =>
    engine.ask({ pool: "web", holder: holder("a"), launch: { workspace: "/w", cores } }).id
  const id = ask()
  await settle()
  assert.equal(ask(1), id)
  assert.equal(engine.lease(id).launch?.cores, 1)
  ask()
  assert.equal(engine.lease(id).launch?.cores, undefined)
})


test("the host takes a turn without a new process, alongside its own command, and does not inherit stale turns", async () => {
  const { config, runner } = setup({ web: proc() })
  const all = withCommands(config, "first")
  const engine = new Engine(all, emptyState(), runner, () => undefined)
  engine.limit("agents", 1)
  runner.manual = true
  const first = engine.ask({ pool: "agents", holder: holder("a") })
  assert.equal(first.state, "ready")
  assert.equal(engine.ask({ pool: "commands", holder: holder("a") }).state, "starting")
  const peer = engine.ask({ pool: "agents", holder: holder("b") })
  assert.equal(peer.position, 1)
  await engine.tick()
  assert.equal(engine.lease(first.id).state, "ready")
  engine.release(first.id)
  assert.equal(engine.lease(peer.id).state, "ready")
  engine.ask({ pool: "agents", holder: holder("c") })
  const restart = new Engine(all, structuredClone(engine.state), runner, () => undefined)
  restart.recover(new Map())
  assert.equal(restart.lease(peer.id).state, "ready")
  assert.equal(restart.list({ holder: "c" })[0]?.state, "queued")
  const next = new Engine(withCommands(config, "second"), structuredClone(engine.state), runner, () => undefined)
  next.recover(new Map())
  assert.deepEqual(next.list({ pool: "agents" }), [])
})

test("an agent's place cannot hold up its own resource on a single core", async () => {
  const { config, runner } = setup({ web: proc() })
  runner.has = { cores: 1, load: 0, memoryFreeMb: 8192 }
  const engine = new Engine(withCommands(config, "first"), emptyState(), runner, () => undefined)
  engine.full({ loadPerCore: 1.5, memoryFreeMb: 1024 })
  assert.equal(engine.ask({pool: "agents", holder: holder("a")}).state, "ready")
  const waiting = engine.ask({pool: "agents", holder: holder("b")})
  assert.equal(waiting.state, "queued")
  assert.equal(engine.ask({pool: "web", holder: holder("a")}).state, "starting")
  await engine.drain()
  assert.equal(engine.lease(waiting.id).state, "queued")
})


test("inventory keeps queue positions without exposing connection details or reading machine pressure", async () => {
  const { engine, runner } = setup({ web: proc({ maxRunning: 2 }) })
  engine.ask({ pool: "web", holder: holder("a") })
  await engine.drain()
  engine.full({ loadPerCore: 1, memoryFreeMb: 1024 })
  runner.has = { ...runner.has, load: 100 }
  engine.ask({ pool: "web", holder: holder("b") })
  engine.ask({ pool: "web", holder: holder("c") })
  runner.room = () => {
    throw new Error("machine readings unavailable")
  }
  const rows = engine.inventory("web", null)
  assert.deepEqual(rows.map((row) => [row.owner, row.position]), [["a", null], ["b", 1], ["c", 2]])
  assert.deepEqual(engine.inventory("web", "c"), [rows[2]])
  assert.ok(!JSON.stringify(rows).includes("http://"))
})
