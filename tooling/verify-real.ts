// Opt-in. Only operates on a new local fixture and the resources it leases.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import type { LeaseView } from "../src/contracts/leases.ts"

const command = fileURLToPath(new URL("../bin/leasehold", import.meta.url))
const root = mkdtempSync(join(tmpdir(), "lh-real-"))
const project = join(root, "project")
const config = join(root, "config.json")
const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, LEASEHOLD_HOME: root, LEASEHOLD_CONFIG: config }
const cli = (...args: string[]) => execFileSync(command, args, { cwd: project, env, encoding: "utf8" })
const clients: Client[] = []
const connect = async (holder: string) => {
  const c = new Client({ name: "leasehold-test", version: "1" })
  clients.push(c)
  await c.connect(new StdioClientTransport({ command, args: ["mcp", "--holder", holder], cwd: project, env }))
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await c.callTool({ name, arguments: args }, { timeout: 300000 })
    if (result.isError)
      throw new Error(
        "MCP " +
          name +
          " failed: " +
          String(
            ((result.structuredContent as { result: unknown } | undefined)?.result as LeaseView | undefined)?.reason ??
              "Request refused",
          ),
      )
    return (result.structuredContent as { result: unknown }).result as LeaseView
  }
}
function sql(connection: string, query: string) {
  const db = new URL(connection)
  return execFileSync("psql", ["-X", "-w", "-v", "ON_ERROR_STOP=1", "-Atqc", query], {
    encoding: "utf8",
    env: {
      PATH: env.PATH,
      PGHOST: db.hostname,
      PGPORT: db.port,
      PGUSER: db.username,
      PGPASSWORD: decodeURIComponent(db.password),
      PGDATABASE: "postgres",
    },
  }).trim()
}
async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (check()) return
    await delay(400)
  }
  throw new Error("Resource cleanup timed out")
}
mkdirSync(project)
try {
  execFileSync("supabase", ["init", "--yes"], { cwd: project, stdio: "ignore" })
  mkdirSync(join(project, "supabase/migrations"), { recursive: true })
  writeFileSync(
    join(project, "supabase/migrations/20261220000000_fixture.sql"),
    "create table public.lh_test(id int primary key);insert into public.lh_test values (1);grant select on public.lh_test to service_role;",
  )
  writeFileSync(
    join(project, "dev.mjs"),
    "import {createServer} from 'node:http';createServer((q,r)=>r.end('leased')).listen(+process.env.PORT,'127.0.0.1')",
  )
  writeFileSync(
    config,
    JSON.stringify({
      tickMs: 1000,
      pools: {
        chrome: { maxRunning: 1 },
        server: { command: "node dev.mjs" },
        supabase: {
          maxRunning: 1,
          checkout: {
            envFile: ".env.lh",
            env: { DATABASE_URL: "{dbUrl}" },
            seed: ["sh", "-c", 'test -n "$DATABASE_URL" && echo seeded >> .seeded'],
            seedNeeds: "db",
            seedRequires: "",
          },
        },
      },
    }),
  )
  const a = await connect("first"),
    b = await connect("second")
  const dev = await a("lease", { pool: "server" })
  assert.equal(await (await fetch(dev.outputs!.URL!)).text(), "leased")
  await a("release", { lease: dev.id })
  console.log("Development server reached and released")
  for (const [pool, variant] of [
    ["chrome", "headless"],
    ["supabase", "full"],
  ]) {
    const lease = await a("lease", { pool, variant, waitMs: 240000 })
    assert.equal(lease.state, "ready")
    const again = await a("lease", { pool, variant })
    assert.equal(again.id, lease.id)
    const waiting = await b("lease", { pool, variant, waitMs: 0 })
    assert.equal(waiting.state, "queued")
    assert.equal(waiting.position, 1)
    if (pool === "chrome") {
      const details = (await (await fetch(lease.outputs!.CDP_URL! + "/json/version")).json()) as {
        webSocketDebuggerUrl: string
      }
      assert.equal(details.webSocketDebuggerUrl, lease.outputs!.CDP_WS_ENDPOINT)
      await a("release", { lease: lease.id })
      const next = await b("lease_wait", { lease: waiting.id, waitMs: 30000 })
      assert.equal(next.state, "ready")
      assert.notEqual(next.profileDir, lease.profileDir)
      await b("release", { lease: next.id })
      console.log("Chrome CDP, reuse, queue handoff and profile isolation passed")
    } else {
      await b("release", { lease: waiting.id })
      const values = lease.outputs!
      const url = values.DATABASE_URL!
      assert.ok(readFileSync(join(project, ".env.lh"), "utf8").includes(url))
      assert.equal(readFileSync(join(project, ".seeded"), "utf8"), "seeded\n")
      assert.equal(sql(url, "insert into public.lh_test values(2); select count(*) from public.lh_test"), "2")
      const api = values.SUPABASE_URL!
      assert.ok((await fetch(api + "/auth/v1/health", { headers: { apikey: values.SUPABASE_ANON_KEY! } })).ok)
      const key = values.SUPABASE_SERVICE_ROLE_KEY!
      const res = await fetch(api + "/rest/v1/lh_test?id=eq.2&select=id", {
        headers: { apikey: key, authorization: "Bearer " + key },
      })
      assert.equal(res.status, 200)
      assert.deepEqual(await res.json(), [{ id: 2 }])
      console.log("Verified SQL, Auth and REST. Checking recovery from confirmed database loss.")
      // Stop just this disposable local CLI project, retaining its volume.
      const directory = join(root, "leases", lease.id, "project")
      execFileSync("supabase", ["stop", "--workdir", directory], { stdio: "ignore", timeout: 180000 })
      await until(() => JSON.parse(readFileSync(join(root, "state.json"), "utf8")).leases[lease.id].state === "stopped")
      const resumed = await a("lease", { pool, variant, waitMs: 240000 })
      assert.equal(resumed.state, "ready")
      assert.equal(resumed.id, lease.id)
      assert.equal(sql(resumed.outputs!.DATABASE_URL!, "select count(*) from public.lh_test"), "2")
      assert.equal(readFileSync(join(project, ".seeded"), "utf8"), "seeded\n")
      await a("release", { lease: lease.id })
      console.log("Supabase queue, migration, verified checkout, seed once, SQL, Auth and REST passed")
    }
  }
} finally {
  for (const c of clients) await c.close().catch(() => {})
  if (existsSync(join(root, "leasehold.sock"))) {
    for (const holder of ["first", "second"]) cli("release", "--holder", holder)
    await until(() => JSON.parse(cli("pools", "--json")).every((pool: { running: number }) => pool.running === 0))
    cli("stop")
    await until(() => !existsSync(join(root, "leasehold.sock")))
  }
  rmSync(root, { recursive: true, force: true })
}
console.log("Standalone verification passed")
