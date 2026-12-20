import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHmac } from "node:crypto"
import { inspect, inside } from "../src/drivers/supabase/files.ts"
import { privateApi, serves, apiKeys, signedFor, belongsTo, excludedFor } from "../src/drivers/supabase/project.ts"
import { removeProject } from "../src/drivers/supabase/commands.ts"
import { prepare } from "../src/drivers/index.ts"
import { parseConfig } from "../src/standalone/config.ts"
import { clearEnv, writeEnv } from "../src/system/env.ts"

const config = 'project_id = "fixture"\n[api]\nport=54321\n[db]\nport=54322\n[auth]\nenabled=true\n'
const owner = { id: "agent", pid: null, label: null }
function fixture(t: import("node:test").TestContext) {
  const workspace = mkdtempSync(join(tmpdir(), "lh-driver-"))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const supabase = join(workspace, "supabase")
  mkdirSync(join(supabase, "migrations"), { recursive: true })
  writeFileSync(join(supabase, "config.toml"), config)
  return { workspace, supabase }
}
test("built-in pools are available without a host or external configuration", () => {
  const { pools } = parseConfig({ pools: { supabase: { maxRunning: 1 } } }, "/tmp")
  assert.deepEqual(Object.keys(pools.supabase!.variants), ["db", "auth", "full"])
  assert.equal(pools.supabase!.maxRunning, 1)
  assert.equal(pools.supabase!.idlePolicy, "stop")
  assert.equal(pools.server!.driver, "server")
  assert.equal(pools.chrome!.driver, "chrome")
  assert.throws(() => parseConfig({ pools: { supabase: { mode: "shared" } } }, "/tmp"))
})
test("server requires an explicitly configured command and does not take it from agent arguments", async () => {
  const { pools } = parseConfig({}, "/tmp")
  await assert.rejects(prepare({ pool: "server", holder: owner }, pools.server!), /Configure/)
})
test("migrations, functions and seeds invalidate the project digest, local CLI cache does not", async (t) => {
  const { workspace, supabase } = fixture(t)
  const digest = async () => (await inspect({ workspace }, "db")).digest
  let before = await digest()
  mkdirSync(join(supabase, ".temp"))
  writeFileSync(join(supabase, ".temp", "cli-latest"), "unused")
  assert.equal(await digest(), before)
  mkdirSync(join(supabase, "functions"))
  for (const name of ["migrations/1_first.sql", "seed.sql", "functions/index.ts"]) {
    writeFileSync(join(supabase, name), "fixture")
    const after = await digest()
    assert.notEqual(after, before)
    before = after
  }
  writeFileSync(join(supabase, "migrations/1_duplicate.sql"), "fixture")
  await assert.rejects(digest(), /more than one migration/)
})
test("workspace inputs and checkout paths cannot follow symlinks or escape the project", async (t) => {
  const { workspace, supabase } = fixture(t)
  symlinkSync(tmpdir(), join(workspace, "link"))
  await assert.rejects(inside(workspace, "link/.env"), /symbolic/)
  await assert.rejects(inside(workspace, "../.env"), /workspace/)
  symlinkSync(join(workspace, "link"), join(supabase, "migrations", "one"))
  await assert.rejects(inspect({ workspace }, "db"), /plain files/)
})
test("seed prerequisites are checked before starting Docker", async (t) => {
  const { workspace } = fixture(t)
  const checkout = { envFile: "", env: {}, seed: ["seed"], seedRequires: "missing", seedNeeds: "db" }
  await assert.rejects(inspect({ workspace, checkout }, "db"), /prerequisite/)
})
test("Supabase variants start only the requested services", () => {
  assert.ok(excludedFor("db").includes("kong"))
  assert.ok(!excludedFor("auth").includes("gotrue"))
  assert.ok(excludedFor("auth").includes("realtime"))
  assert.ok(!excludedFor("full").includes("realtime"))
  assert.ok(excludedFor("full").includes("studio"))
})
test("private API keys differ per stack and fixed credentials cannot override them", () => {
  const a = apiKeys("fixture-a")
  const b = apiKeys("fixture-b")
  assert.notEqual(a.secret_key, b.secret_key)
  const jwt = "header.payload." + createHmac("sha256", a.jwt_secret).update("header.payload").digest("base64url")
  assert.ok(signedFor(jwt, a.jwt_secret))
  assert.ok(!signedFor(jwt, b.jwt_secret))
  assert.throws(() => privateApi(config + 'anon_key="other"\n', "test"), /API keys/)
  assert.throws(() => privateApi(config + 'signing_keys_path="shared"\n', "test"), /API keys/)
})
test("database credentials require the exact labeled container and local port block", () => {
  const binding = ["supabase_db_example|0.0.0.0:35022->5432/tcp"]
  const url = "postgres://postgres:fixture@127.0.0.1:35022/postgres"
  assert.ok(serves(binding, "supabase_db_example", url, 5432))
  assert.ok(!serves(binding, "supabase_db_foreign", url, 5432))
  assert.ok(!serves(binding, "supabase_db_example", url.replace("127.0.0.1", "remote.test"), 5432))
  assert.ok(!serves(binding, "supabase_db_example", url, 8000))
  assert.ok(belongsTo({ needs: "db", dbUrl: url }, 0))
  assert.ok(!belongsTo({ needs: "db", dbUrl: url }, 1))
})
test("cleanup refuses foreign Docker projects", async () => {
  for (const name of ["", "production", "databases-owner", "lh-1234-l-test"])
    await assert.rejects(removeProject(name), /Unrecognized/)
})
test("cleanup only removes the current lease's environment block", async (t) => {
  const { workspace } = fixture(t)
  const path = join(workspace, ".env")
  writeFileSync(path, "MY_SETTING=yes\n")
  await writeEnv(path, "a", { DATABASE_URL: "first" })
  await writeEnv(path, "b", { DATABASE_URL: "second" })
  await clearEnv(path, "a", true)
  assert.ok(readFileSync(path, "utf8").includes("second"))
  await clearEnv(path, "b", true)
  assert.equal(readFileSync(path, "utf8"), "MY_SETTING=yes\n")
  const fresh = join(workspace, ".env.temporary")
  await writeEnv(fresh, "c", { URL: "third" })
  await clearEnv(fresh, "c", true)
  assert.ok(!existsSync(fresh))
})
