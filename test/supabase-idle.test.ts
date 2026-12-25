import assert from "node:assert/strict"
import { rmSync, writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import type { LeaseService } from "../src/contracts/leases.ts"
import { defaultMcpOptions } from "../src/mcp/options.ts"
import { leaseTools } from "../src/mcp/tools.ts"
import { localService, readState, writeState } from "../src/standalone/runtime.ts"
import { leaseholds } from "./fixtures/leaseholds.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const LIMIT = 2 * HOUR
const ANSWER = 10 * MINUTE

// A ready lease nobody uses. Only the stack's own services are at work in it.
async function leased(t: TestContext, supabase: Record<string, unknown> = {}) {
  const one = leaseholds(t)
  const home = one.open("home", undefined, supabase)
  const id = await home.ask("a")
  await home.engine.drain()
  assert.equal(home.engine.lease(id).state, "ready", String(home.engine.lease(id).reason))
  const beats = async (count: number, apart: number) => {
    for (let i = 0; i < count; i++) await home.beat(apart)
  }
  const lease = home.engine.lease(id)
  const asks = () => home.engine.state.events.filter((one) => one.kind === "asked" && one.lease === id).length
  return { ...one, ...home, id, lease, beats, asks, askAs: home.lease, again: () => home.lease("a") }
}

test("the reported case, nobody waiting: freed after the limit and ten minutes", async (t) => {
  const { lease, beats, asks, looks, running, engine } = await leased(t)
  await beats(11, 10 * MINUTE)
  await beats(9, MINUTE)
  assert.deepEqual([lease.state, asks(), looks()], ["ready", 0, 0], "nothing looks inside before the limit")
  await beats(1, MINUTE)
  assert.deepEqual([lease.state, asks()], ["ready", 1])
  assert.equal(lease.asked?.for, null)
  assert.match(engine.view(lease).message, /for 2 h.*say you are using it.*10 min/)
  await beats(9, MINUTE)
  assert.equal(lease.state, "ready", "it still has a minute to answer")
  await beats(1, MINUTE)
  assert.equal(lease.state, "stopped")
  assert.deepEqual(running(), [])
})

test("the reported case, others waiting: the first of them has a database twenty minutes later", async (t) => {
  const { engine, lease, ask, beats, asks } = await leased(t)
  engine.limit("supabase", 1)
  const waiting = [await ask("b"), await ask("c"), await ask("d"), await ask("e"), await ask("f")]
  await beats(10, MINUTE)
  assert.deepEqual([asks(), lease.asked?.for], [1, waiting[0]])
  await beats(10, MINUTE)
  assert.equal(lease.state, "stopped")
  assert.deepEqual(
    waiting.map((id) => engine.lease(id).state),
    ["ready", "queued", "queued", "queued", "queued"],
  )
})

test("the reported case where waiting asks nobody sooner: freed after the limit and ten minutes", async (t) => {
  const { engine, lease, ask, beats } = await leased(t, { contention: false })
  engine.limit("supabase", 1)
  const waiting = await ask("b")
  await beats(12, 10 * MINUTE)
  assert.equal(lease.state, "ready")
  await beats(10, MINUTE)
  assert.equal(lease.state, "stopped")
  assert.equal(engine.lease(waiting).state, "ready")
})

for (const [who, says] of [
  ["its host", "using"],
  ["its shell hook", "atWork"],
] as const)
  test(`an agent at work for six hours without one database call is never asked, as ${who} says so`, async (t) => {
    const { engine, lease, ask, beat, asks, looks } = await leased(t)
    engine.limit("supabase", 1)
    await ask("b")
    for (let i = 0; i < 72; i++) {
      if (says === "using") engine.using(lease.id)
      else engine.atWork("a")
      await beat(5 * MINUTE)
    }
    assert.deepEqual([lease.state, asks(), looks()], ["ready", 0, 0])
  })

test("a stopped database comes back with its data when its holder asks", async (t) => {
  const { engine, lease, beats, reaches, launch, runner } = await leased(t)
  const before = engine.view(lease).outputs!.DATABASE_URL!
  await beats(3, HOUR)
  await beats(1, ANSWER)
  assert.equal(lease.state, "stopped")
  const { usedAt } = lease
  runner.clock += MINUTE
  engine.atWork("a")
  assert.deepEqual([lease.state, lease.usedAt], ["stopped", usedAt], "work elsewhere is no use of it")
  const again = engine.ask(await launch("a"))
  await engine.drain()
  assert.equal(again.id, lease.id)
  assert.deepEqual([lease.state, engine.view(lease).outputs!.DATABASE_URL], ["ready", before])
  assert.ok(reaches(before))
})

test("Leasehold's own looks never count as use", async (t) => {
  const { engine, lease, ask, beats } = await leased(t)
  engine.limit("supabase", 1)
  const waiting = await ask("b")
  for (let i = 0; i < 20; i++) {
    // A listing checks the login of every lease that is ready.
    assert.equal((await engine.verified(lease)).state, "ready")
    await beats(1, MINUTE)
  }
  assert.equal(lease.state, "stopped")
  assert.equal(engine.lease(waiting).state, "ready")
})

for (const [change, file, text] of [
  ["was given a migration", "supabase/migrations/2_more.sql", "select 1;\n"],
  ["cannot be read any more", "supabase/migrations/1_again.sql", "select 1;\n"],
] as const)
  test(`a database Leasehold stopped comes back as it was when its project ${change}`, async (t) => {
    const { engine, lease, beats, reaches, projects, ...one } = await leased(t)
    const before = engine.view(lease).outputs!.DATABASE_URL!
    const volumes = projects()
    writeFileSync(join(lease.launch!.workspace, file), text)
    await beats(2, HOUR)
    await beats(1, ANSWER)
    assert.equal(lease.state, "stopped")
    engine.using(lease.id)
    await engine.drain()
    assert.equal(lease.state, "ready", String(lease.reason))
    // Asking says what became of the project, and what a fresh database costs.
    const again = await one.again()
    assert.equal(again.id, lease.id)
    assert.ok(reaches(before))
    if (change === "cannot be read any more") return assert.equal(again.projectChanged, undefined, "nobody can tell")
    assert.equal(again.projectChanged, true)
    assert.match(again.message, /project changed since.*release.*deletes this database and its data/s)
    // Their own plain choice makes a fresh one.
    engine.release(lease.id)
    await engine.drain()
    const fresh = await one.again()
    await engine.drain()
    assert.notEqual(fresh.id, lease.id)
    assert.equal(engine.view(engine.lease(fresh.id)).projectChanged, undefined)
    assert.ok(!projects().includes(volumes[0]!))
  })

const CHANGED = /project changed since.*releasing it deletes this database and its data/s

// What an agent reads when it calls the tool.
const toolsOf = async (service: LeaseService) => {
  const holder = { id: "a", pid: null, label: null }
  const { tools } = await leaseTools(service, { ...defaultMcpOptions({}), holder, waitMs: 0, pools: ["supabase"] })
  return async (name: string, input: Record<string, unknown>) =>
    (await tools.find((one) => one.name === name)!.call(input)).text
}

for (const how of ["using", "lease", "held"])
  test(`a changed project is told by ${how} on a stopped database, and by every answer after`, async (t) => {
    const { engine, lease, beats } = await leased(t)
    const service = localService(engine, { workspace: lease.launch!.workspace })
    const call = await toolsOf(service)
    const asks = (name: string) =>
      call(name, name === "lease" ? { pool: "supabase", variant: "db" } : name === "held" ? {} : { lease: lease.id })
    const migration = join(lease.launch!.workspace, "supabase/migrations/2_more.sql")
    assert.doesNotMatch(await asks("held"), CHANGED)
    await beats(2, HOUR)
    await beats(1, ANSWER)
    assert.equal(lease.state, "stopped")
    writeFileSync(migration, "select 1;\n")
    // A host and the HTTP API say `using` without looking at the lease first, as the tool does.
    assert.match(how === "using" ? (await service.using(lease.id)).message : await asks(how), CHANGED)
    if (how === "held") await asks("using")
    await engine.drain()
    assert.equal(lease.state, "ready")
    const told = engine.state.events.filter((one) => one.kind === "ready").at(-1)
    assert.match(told!.message, CHANGED, "and the message that it is ready")
    for (const name of ["held", "using", "lease", "lease_wait"]) assert.match(await asks(name), CHANGED, name)
    // Undone, there is nothing to tell any more.
    rmSync(migration)
    for (const name of ["held", "using", "lease", "lease_wait"]) assert.doesNotMatch(await asks(name), CHANGED, name)
  })

test("a hundred words that a ready database is in use read its project no more than once", async (t) => {
  const { engine, lease } = await leased(t)
  const service = localService(engine, { workspace: lease.launch!.workspace })
  const migration = join(lease.launch!.workspace, "supabase/migrations/2_more.sql")
  const read = t.mock.method(fs, "readFile")
  syncBuiltinESMExports()
  t.after(() => {
    read.mock.restore()
    syncBuiltinESMExports()
  })
  const reads = () => read.mock.calls.filter(({ arguments: [path] }) => String(path).endsWith("supabase/config.toml")).length
  // As a host says it, through the tool of its worker.
  const call = await toolsOf(service)
  for (let i = 0; i < 100; i++) {
    await call("using", { lease: lease.id })
    engine.atWork("a")
  }
  assert.ok(reads() <= 1, String(reads()))
  // It repeats what the last answer that handed the database out had found.
  writeFileSync(migration, "select 1;\n")
  assert.equal((await service.using(lease.id)).projectChanged, undefined)
  assert.equal((await service.get(lease.id)).projectChanged, true)
  assert.ok(reads() > 0, "the reads are counted")
  assert.match((await service.using(lease.id)).message, CHANGED)
  // Nor is a project that cannot be read at the moment another one.
  writeFileSync(join(lease.launch!.workspace, "supabase/migrations/2_again.sql"), "select 1;\n")
  assert.equal((await service.get(lease.id)).projectChanged, true)
  rmSync(migration)
  rmSync(join(lease.launch!.workspace, "supabase/migrations/2_again.sql"))
  assert.equal((await service.get(lease.id)).projectChanged, undefined)
  writeFileSync(join(lease.launch!.workspace, "supabase/migrations/1_again.sql"), "select 1;\n")
  assert.equal((await service.get(lease.id)).projectChanged, undefined)
})

test("a database that comes back tells of the change when it is ready, whoever brought it back", async (t) => {
  const { engine, lease, beats } = await leased(t)
  await beats(2, HOUR)
  await beats(1, ANSWER)
  writeFileSync(join(lease.launch!.workspace, "supabase/migrations/2_more.sql"), "select 1;\n")
  engine.using(lease.id)
  await engine.drain()
  assert.match(engine.view(lease).message, CHANGED)
})

test("a database that never was built is built from the project as it is", async (t) => {
  const { engine, launch, lease: first, ...one } = await leased(t)
  engine.limit("supabase", 1)
  const { launch: b } = await launch("b")
  const waiting = await one.askAs("b")
  assert.equal(waiting.state, "queued")
  writeFileSync(join(b.workspace, "supabase/migrations/2_more.sql"), "select 1;\n")
  const again = await one.askAs("b")
  assert.equal(again.projectChanged, undefined)
  engine.release(first.id)
  await engine.drain()
  assert.equal(engine.lease(again.id).state, "ready", String(engine.lease(again.id).reason))
})

test("a client in the middle of a statement answers for its holder, for as long as it runs", async (t) => {
  const { lease, beats, asks, clientSilentFor } = await leased(t)
  clientSilentFor(0)
  await beats(12, HOUR)
  assert.deepEqual([lease.state, asks()], ["ready", 0])
  clientSilentFor(null)
  await beats(2, HOUR)
  assert.equal(asks(), 1)
  // Work that starts again within the ten minutes is an answer too.
  clientSilentFor(0)
  await beats(1, MINUTE)
  assert.equal(lease.asked, null)
})

test("an open transaction counts until it has been silent for the limit, and then ends like the rest", async (t) => {
  const { lease, beats, asks, clientSilentFor } = await leased(t)
  await beats(2, HOUR - 10 * MINUTE)
  // Opened 90 minutes before the limit is reached, and nothing said in it since.
  clientSilentFor(90 * MINUTE)
  await beats(1, 20 * MINUTE)
  assert.deepEqual([lease.state, asks()], ["ready", 0])
  await beats(1, 29 * MINUTE)
  assert.equal(asks(), 0)
  clientSilentFor(LIMIT)
  await beats(1, MINUTE)
  assert.equal(asks(), 1, "asked once it was silent for the limit, not a whole limit later")
  clientSilentFor(LIMIT + ANSWER)
  await beats(1, ANSWER)
  assert.equal(lease.state, "stopped")
})

test("an open transaction is not given to one who waits while it is within the limit", async (t) => {
  const { engine, lease, ask, beats, asks, clientSilentFor } = await leased(t)
  engine.limit("supabase", 1)
  await ask("b")
  for (let minutes = 15; minutes <= 115; minutes += 10) {
    clientSilentFor(minutes * MINUTE)
    await beats(1, 10 * MINUTE)
  }
  assert.deepEqual([lease.state, asks()], ["ready", 0])
})

test("time the machine slept does not make a transaction silent", async (t) => {
  const { lease, beats, asks, clientSilentFor } = await leased(t)
  await beats(1, HOUR)
  clientSilentFor(9 * HOUR)
  await beats(1, 9 * HOUR) // eight of them asleep
  assert.deepEqual([lease.state, asks()], ["ready", 0], "awake it was silent for one hour")
  clientSilentFor(10 * HOUR)
  await beats(1, HOUR)
  assert.equal(asks(), 1)
})

test("a database that does not answer who is at work ends like one nobody uses", async (t) => {
  const { lease, beats, asks, clientSilentFor } = await leased(t)
  clientSilentFor("fails")
  await beats(2, HOUR)
  assert.equal(asks(), 1, "its holder is asked")
  await beats(1, ANSWER)
  assert.equal(lease.state, "stopped")
})

test("a lease that is kept is neither looked into nor asked", async (t) => {
  const { engine, lease, ask, beats, asks, looks } = await leased(t)
  engine.keep(lease.id, true)
  engine.limit("supabase", 1)
  await ask("b")
  await beats(12, HOUR)
  assert.deepEqual([lease.state, asks(), looks()], ["ready", 0, 0])
})

test("time the machine slept, and a clock that jumps, are nobody's idle time", async (t) => {
  const { lease, asks, beat, beats, runner } = await leased(t)
  await beat(8 * LIMIT)
  assert.equal(asks(), 0)
  // Set back by a year, the clock must not stop the limit either.
  runner.clock -= 365 * 24 * HOUR
  await beat(MINUTE)
  await beats(2, HOUR)
  assert.equal(asks(), 1)
  await beats(1, ANSWER)
  assert.equal(lease.state, "stopped")
})

test("time Leasehold itself was not running is nobody's idle time", async (t) => {
  const { root, engine, open, id, runner, beats, clientSilentFor } = await leased(t)
  await beats(1, HOUR / 2)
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
  assert.ok(again.idle() >= HOUR / 2, "what it had been idle before still counts")
  // Nor does it make a transaction silent, however often Leasehold starts again.
  writeState(saved, again.engine.state)
  const third = open("home", readState(saved))
  third.runner.clock = again.runner.clock
  third.engine.recover(new Map())
  clientSilentFor(8 * LIMIT + HOUR / 2)
  await third.beat(HOUR)
  assert.equal(third.engine.lease(id).asked, null)
  // Saved by the version before, which kept no time of its last beat.
  const { beatAt: _, ...older } = structuredClone(engine.state)
  const upgraded = await reopened(older)
  assert.equal(upgraded.engine.lease(id).state, "ready")
})
