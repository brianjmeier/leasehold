// The question itself, put to a real Postgres where this machine has one.
import assert from "node:assert/strict"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { OWN_NAME, silentFor, WORK_QUESTION } from "../src/drivers/supabase/project.ts"

const FOLDERS = (process.env.PATH ?? "").split(":").concat("/usr/lib/postgresql/17/bin", "/usr/lib/postgresql/16/bin")
const bin = FOLDERS.find((one) => existsSync(join(one, "initdb")) && existsSync(join(one, "postgres")))

describe("whom Postgres names as at work", { skip: bin === undefined && "no Postgres server here" }, () => {
  // Socket paths have to stay short.
  const root = mkdtempSync("/tmp/lh-pg-")
  const args = ["-X", "-w", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-h", root, "-d", "postgres"]
  const sql = (user: string, text: string) =>
    execFileSync(join(bin!, "psql"), [...args, "-U", user], { input: text, encoding: "utf8", stdio: "pipe" })
  const silent = () => silentFor(sql("supabase_admin", WORK_QUESTION))
  const sessions: ChildProcess[] = []
  // A client that is connected and has run the text, or runs it still when it does not end.
  const client = async (user: string, text: string, name = "app") => {
    const env = { ...process.env, PGAPPNAME: name }
    const child = spawn(join(bin!, "psql"), [...args, "-U", user], { stdio: ["pipe", "pipe", "ignore"], env })
    sessions.push(child)
    child.stdin!.write("select pg_backend_pid();\n" + text + "\n")
    const [pid] = await once(child.stdout!, "data")
    await delay(150)
    return async () => {
      // Postgres finishes a statement whose client has gone, so its session is ended there.
      sql("supabase_admin", `select pg_terminate_backend(${Number(pid)}, 5000)`)
      child.kill()
    }
  }
  let server: ChildProcess

  before(async () => {
    const data = join(root, "data")
    const setup = ["-D", data, "-U", "supabase_admin", "-A", "trust", "--no-sync"]
    execFileSync(join(bin!, "initdb"), setup, { stdio: "pipe" })
    const settings = ["listen_addresses=", "unix_socket_directories=" + root, "fsync=off"]
    server = spawn(join(bin!, "postgres"), ["-D", data, ...settings.flatMap((one) => ["-c", one])], {
      stdio: "ignore",
    })
    for (let i = 0; !existsSync(join(root, ".s.PGSQL.5432")); i++) {
      if (i > 200) throw new Error("Postgres did not start")
      await delay(50)
    }
    for (let i = 0; i < 50; i++)
      try {
        sql("supabase_admin", "select 1")
        break
      } catch {
        await delay(50)
      }
    sql("supabase_admin", "create role postgres login; create role app_user login; create role authenticator login;")
  })
  after(() => {
    for (const one of sessions) one.kill()
    server?.kill("SIGQUIT")
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  test("nobody, with only the stack's own services at work", async () => {
    const ends = [
      await client("supabase_admin", "select pg_sleep(30);"),
      await client("authenticator", "begin;"),
      await client("postgres", "select pg_sleep(30);", "pg_cron"),
      await client("postgres", "select pg_sleep(30);", OWN_NAME),
      await client("postgres", ""),
    ]
    assert.equal(silent(), null, "nor is a connection that asks nothing")
    for (const end of ends) await end()
  })

  test("a client of any role of the project's, for as long as its statement runs", async () => {
    for (const role of ["postgres", "app_user"]) {
      const end = await client(role, "select pg_sleep(30);")
      assert.equal(silent(), 0, role)
      await end()
      assert.equal(silent(), null)
    }
  })

  test("a client in a transaction, since it last said something", async () => {
    for (const waits of ["begin; select 1;", "\\set ON_ERROR_STOP off\nbegin; select 1/0;"]) {
      const end = await client("postgres", waits)
      await delay(1000)
      const ms = silent()
      assert.ok(ms !== null && ms > 900 && ms < 10_000, waits + ms)
      const second = await client("app_user", "select pg_sleep(30);")
      assert.equal(silent(), 0, "the least silent of them counts")
      await second()
      await end()
    }
  })
})
