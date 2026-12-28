import assert from "node:assert/strict"
import { test } from "node:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { inspect } from "../src/drivers/supabase/files.ts"
import { stopStack } from "../src/drivers/supabase/index.ts"
import { machine, STATIC } from "./fixtures/supabase-machine.ts"

const RECIPE = {
  envFile: ".env",
  env: { DATABASE_URL: "{dbUrl}", APP_DATABASE_URL: "{dbUrl:app_user}" },
  otherEnvFiles: { "apps/web/.env.local": { DATABASE_URL: "{dbUrl:app_admin}", PORT: "{dbPort}" } },
  seed: [],
  seedNeeds: "db",
  seedRequires: "",
}

const linesIn = (path: string): Record<string, string> =>
  Object.fromEntries(
    readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => /^\w+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  )
const urlsIn = (workspace: string) => {
  const main = linesIn(join(workspace, ".env"))
  return [main.DATABASE_URL!, main.APP_DATABASE_URL!, linesIn(join(workspace, "apps/web/.env.local")).DATABASE_URL!]
}

test("no login of an ended lease reaches the next lease on its port", async (t) => {
  const { checkoutOf, stackOf, start, reaches } = machine(t)
  const [one, other] = [checkoutOf("one"), checkoutOf("other")]
  const first = await stackOf("l-00000001", one, RECIPE)
  await start(first)
  const old = urlsIn(one)
  assert.deepEqual(old.map(reaches), [true, true, true])
  await stopStack(first, false)
  await start(await stackOf("l-00000002", other, RECIPE))
  const now = urlsIn(other)
  assert.deepEqual(
    now.map((url) => [new URL(url).username, new URL(url).port]),
    old.map((url) => [new URL(url).username, new URL(url).port]),
  )
  assert.deepEqual([now.map(reaches), old.map(reaches)], [
    [true, true, true],
    [false, false, false],
  ])
  assert.ok(!reaches(now[1]!.replace(new URL(now[1]!).password, STATIC)))
})

test("a lease writes every env file it names and takes its lines out of each when it ends", async (t) => {
  const { checkoutOf, stackOf, start } = machine(t)
  const workspace = checkoutOf("one")
  writeFileSync(join(workspace, ".env"), "MINE=yes\n")
  const stack = await stackOf("l-00000001", workspace, RECIPE)
  const { checkout } = await start(stack)
  const web = join(workspace, "apps/web/.env.local")
  assert.deepEqual(checkout, { envFile: join(stack.launch.workspace, ".env"), otherEnvFiles: [web], seeded: null })
  assert.deepEqual(Object.keys(linesIn(join(workspace, ".env"))), ["MINE", "DATABASE_URL", "APP_DATABASE_URL"])
  assert.deepEqual(Object.keys(linesIn(web)), ["DATABASE_URL", "PORT"])
  await stopStack(stack, false)
  assert.equal(readFileSync(join(workspace, ".env"), "utf8"), "MINE=yes\n")
  assert.ok(!existsSync(web))
})

test("a login the seed creates or resets still belongs to the lease alone", async (t) => {
  const { checkoutOf, stackOf, start, reaches } = machine(t)
  const workspace = checkoutOf("one")
  const seeds = ["app_user", "late_user"].map((role) => `docker create-role ${role} ${STATIC}`).join(" && ")
  const recipe = {
    ...RECIPE,
    env: { ...RECIPE.env, LATE_DATABASE_URL: "{dbUrl:late_user}" },
    seed: ["sh", "-c", seeds],
  }
  await start(await stackOf("l-00000001", workspace, recipe))
  assert.deepEqual(
    [...urlsIn(workspace), linesIn(join(workspace, ".env")).LATE_DATABASE_URL!].map(reaches),
    [true, true, true, true],
  )
})

test("a login no migration or seed creates fails the lease by its name", async (t) => {
  const { checkoutOf, stackOf, start } = machine(t)
  const recipe = { ...RECIPE, env: { DATABASE_URL: "{dbUrl:nobody}" } }
  await assert.rejects(start(await stackOf("l-00000001", checkoutOf("one"), recipe)), /no role nobody/)
})

test("a stopped lease comes back with the same logins", async (t) => {
  const { checkoutOf, stackOf, start, reaches } = machine(t)
  const workspace = checkoutOf("one")
  const stack = await stackOf("l-00000001", workspace, RECIPE)
  await start(stack)
  const before = urlsIn(workspace)
  await stopStack(stack, true)
  assert.ok(!existsSync(join(workspace, "apps/web/.env.local")))
  await start(stack)
  assert.deepEqual([urlsIn(workspace), before.map(reaches)], [before, [true, true, true]])
})

test("a recipe from before other env files builds the lease it always did", async (t) => {
  const { checkoutOf } = machine(t)
  const workspace = realpathSync(checkoutOf("one"))
  const { otherEnvFiles: _, ...before } = { ...RECIPE, env: { DATABASE_URL: "{dbUrl}" } }
  const digest = async (checkout: unknown) => (await inspect({ workspace, checkout }, "db")).digest
  // What a lease already on disk was digested from.
  const recipe = { ...before, env: [{ name: "DATABASE_URL", value: "{dbUrl}" }] }
  const hash = createHash("sha256").update(JSON.stringify([workspace, "db", recipe]))
  for (const file of ["supabase/config.toml", "supabase/migrations/1_roles.sql"]) {
    const data = readFileSync(join(workspace, file))
    hash.update(JSON.stringify([file, data.length])).update(data)
  }
  assert.equal(await digest(before), hash.digest("hex"))
  assert.equal(await digest({ ...before, otherEnvFiles: {} }), await digest(before))
  assert.notEqual(await digest({ ...before, otherEnvFiles: { "web/.env": {} } }), await digest(before))
})

test("the lines a lease writes under supabase/ do not make it another project", async (t) => {
  const { checkoutOf, stackOf, start } = machine(t)
  const workspace = checkoutOf("one")
  mkdirSync(join(workspace, "supabase/functions"))
  writeFileSync(join(workspace, "supabase/functions/.env"), "MINE=yes")
  const recipe = {
    ...RECIPE,
    envFile: "supabase/.env",
    otherEnvFiles: { "./supabase/functions/.env": { DATABASE_URL: "{dbUrl}" } },
  }
  const stack = await stackOf("l-00000001", workspace, recipe)
  await start(stack)
  assert.equal((await stackOf("l-00000001", workspace, recipe)).launch.digest, stack.launch.digest)
  await stopStack(stack, true)
  await start(stack)
})

test("a stopped lease comes back after its database lost a role", async (t) => {
  const { checkoutOf, stackOf, start, reaches, dropRole } = machine(t)
  const workspace = checkoutOf("one")
  const stack = await stackOf("l-00000001", workspace, RECIPE)
  await start(stack)
  dropRole("app_user")
  await stopStack(stack, true)
  await start(stack)
  assert.deepEqual(urlsIn(workspace).map(reaches), [true, false, true])
})

test("a lease from before other env files still removes the file it made", async (t) => {
  const { checkoutOf, stackOf, start } = machine(t)
  const workspace = checkoutOf("one")
  const { otherEnvFiles: _, ...recipe } = RECIPE
  const stack = await stackOf("l-00000001", workspace, recipe)
  await start(stack)
  const file = join(stack.workdir, "stack.json")
  const { createdEnvs, ...record } = JSON.parse(readFileSync(file, "utf8"))
  writeFileSync(file, JSON.stringify({ ...record, createdEnv: createdEnvs[".env"] }))
  await stopStack(stack, false)
  assert.ok(!existsSync(join(workspace, ".env")))
})

test("an env file that is a folder is refused before anything starts", async (t) => {
  const { checkoutOf, stackOf } = machine(t)
  const workspace = checkoutOf("one")
  mkdirSync(join(workspace, "apps/web"), { recursive: true })
  await assert.rejects(stackOf("l-00000001", workspace, { ...RECIPE, otherEnvFiles: { "apps/web": {} } }), /apps\/web/)
})

test("a stack with an API comes back with the same keys", async (t) => {
  const { checkoutOf, stackOf, start } = machine(t)
  const stack = await stackOf("l-00000001", checkoutOf("one"), undefined, "auth")
  const { outputs } = await start(stack)
  assert.match(outputs.SUPABASE_SERVICE_ROLE_KEY!, /^sb_secret_/)
  await stopStack(stack, true)
  assert.deepEqual((await start(stack)).outputs, outputs)
})

test("a database is kept to what one may take, each time it starts, and to nothing unless that is said", async (t) => {
  const { checkoutOf, stackOf, start, limits } = machine(t)
  const stack = await stackOf("l-00000001", checkoutOf("app"), undefined)
  await start(stack)
  assert.deepEqual(limits(), [])
  await stopStack(stack, true)
  await start({ ...stack, launch: { ...stack.launch, cores: 2, memoryMb: 1024 } })
  await stopStack(stack, true)
  // The machine has four.
  await start({ ...stack, launch: { ...stack.launch, cores: 16 } })
  const [both, cores] = limits()
  assert.match(both!, /^--cpus 2 --memory 1024m --memory-swap 1024m supabase_db_lh-/)
  assert.match(cores!, /^--cpus 4 supabase_db_lh-/)
})
