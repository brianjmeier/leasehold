import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { inspect } from "../src/drivers/supabase/files.ts"
import { startStack, stopStack } from "../src/drivers/supabase/index.ts"

const PATH = process.env.PATH
const STATIC = "static"

function machine(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "lh-stack-"))
  const programs = join(root, "bin")
  mkdirSync(programs)
  for (const name of ["docker", "supabase"])
    copyFileSync(new URL("./fixtures/supabase-stand-in.mjs", import.meta.url), join(programs, name))
  writeFileSync(join(programs, "package.json"), '{"type":"module"}')
  writeFileSync(join(programs, "servers.json"), "{}")
  process.env.PATH = programs + delimiter + PATH
  t.after(() => {
    process.env.PATH = PATH
    rmSync(root, { recursive: true, force: true })
  })

  const checkoutOf = (name: string) => {
    const workspace = join(root, name)
    mkdirSync(join(workspace, "supabase/migrations"), { recursive: true })
    writeFileSync(join(workspace, "supabase/config.toml"), 'project_id = "app"\n[api]\nport=54321\n[db]\nport=54322\n')
    writeFileSync(
      join(workspace, "supabase/migrations/1_roles.sql"),
      `create role app_user login password '${STATIC}';\ncreate role app_admin;\n`,
    )
    return workspace
  }
  const stackOf = async (leaseId: string, workspace: string, checkout: unknown) => ({
    leaseId,
    workdir: join(root, "leases", leaseId),
    variant: "db",
    slot: 0,
    launch: { workspace, checkout, digest: (await inspect({ workspace, checkout }, "db")).digest },
  })
  const start = (stack: Awaited<ReturnType<typeof stackOf>>) => startStack(stack, async () => false)
  // Whether the server listening on the URL's port now lets its login in.
  const reaches = (url: string) => {
    const { port, username, password } = new URL(url)
    const servers = Object.values(
      JSON.parse(readFileSync(join(programs, "servers.json"), "utf8")) as Record<
        string,
        { port: string; running: boolean; roles: Record<string, string> }
      >,
    )
    const listening = servers.find((one) => one.running && one.port === port)
    return listening !== undefined && listening.roles[username] === password
  }
  const dropRole = (role: string) => {
    const file = join(programs, "servers.json")
    const servers = JSON.parse(readFileSync(file, "utf8")) as Record<string, { roles: Record<string, string> }>
    for (const server of Object.values(servers)) delete server.roles[role]
    writeFileSync(file, JSON.stringify(servers))
  }
  return { checkoutOf, stackOf, start, reaches, dropRole }
}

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
