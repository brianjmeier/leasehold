import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { existsSync, rmSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { after, before, describe, test } from "node:test"

import { connect, type Client } from "../src/standalone/client.ts"
import { parseConfig } from "../src/standalone/config.ts"
import { AlreadyRunning, startDaemon, type Daemon } from "../src/standalone/daemon.ts"
import { instancePrefix, type LeaseView } from "../src/standalone/engine/index.ts"
import { findChrome, systemRunner } from "../src/standalone/runner.ts"
import { listenAtWork } from "../src/system/at-work.ts"

const CLI = new URL("../src/cli.ts", import.meta.url).pathname
const SERVER = "require('http').createServer((q,r)=>r.end('ok '+process.pid)).listen(+process.argv.at(-1),'127.0.0.1')"

const groupAlive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 8_000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.fail(`timed out waiting until ${what}`)
}

describe("leasehold end to end", () => {
  let home: string
  let configPath: string
  let daemon: Daemon
  let client: Client
  const children: ChildProcess[] = []

  before(async () => {
    home = mkdtempSync(join(tmpdir(), "leasehold-"))
    const raw = {
      tickMs: 100,
      sweepEveryMs: 200,
      sweepGraceMs: 0,
      pools: {
        web: {
          maxRunning: 2,
          idleMs: 1_500,
          contention: { askAfterMs: 60_000, answerWithinMs: 500 },
          basePort: 0,
          variants: {
            plain: {
              start: [process.execPath, "-e", SERVER, "{port}"],
              ready: { http: "http://127.0.0.1:{port}/" },
              outputs: { WEB_URL: "http://127.0.0.1:{port}" },
            },
          },
          guard: { patterns: ["\\bserve-web\\b"] },
        },
        chrome: { maxRunning: 1, basePort: 0 },
      },
    }
    // The builtin chrome pool, but on free ports so a test never meets a real one.
    const builtins = parseConfig({}, home).pools.chrome
    raw.pools.chrome = {
      ...JSON.parse(JSON.stringify(builtins)),
      maxRunning: 1,
      basePort: 0,
      contention: false,
      guard: null,
      sweep: null,
      strays: null,
      maxMemoryMb: 4096,
    }
    configPath = join(home, "config.json")
    writeFileSync(configPath, JSON.stringify(raw))
    daemon = await startDaemon({ config: parseConfig(raw, home), socket: join(home, "leasehold.sock") })
    client = connect({ home, socket: daemon.socket, autostart: false })
  })

  after(async () => {
    for (const child of children) child.kill("SIGKILL")
    for (const one of await client.call<LeaseView[]>("GET", "/leases"))
      await client.call("POST", `/leases/${one.id}/release`, {})
    await new Promise((resolve) => setTimeout(resolve, 300))
    await daemon.close()
    rmSync(home, { recursive: true, force: true })
  })

  test("another daemon cannot recover or unlink the active socket", async () => {
    await assert.rejects(startDaemon({ config: daemon.engine.config, socket: daemon.socket }), AlreadyRunning)
    assert.equal((await client.call<{ pid: number }>("GET", "/health")).pid, process.pid)
  })

  test("a lease brings up a real process, writes the env file, and release takes both away", async () => {
    const envFile = join(home, "app.env")
    writeFileSync(envFile, "KEEP_ME=1\n")
    const asked = await client.call<LeaseView>("POST", "/leases", {
      pool: "web",
      holder: { id: "t1", pid: process.pid },
      envFile,
    })
    const view = await client.call<LeaseView>("GET", `/leases/${asked.id}/wait?timeoutMs=8000`)
    assert.equal(view.state, "ready", view.message)
    const url = view.outputs?.WEB_URL as string
    assert.match(await (await fetch(url)).text(), /^ok \d+/)
    await until("the env file is written", () => readFileSync(envFile, "utf8").includes(`WEB_URL=${url}`))
    assert.match(readFileSync(envFile, "utf8"), /^KEEP_ME=1\n# >>> leasehold /)
    const pgid = daemon.engine.state.instances[daemon.engine.lease(view.id).instance as string]?.pgid as number
    assert.ok(groupAlive(pgid))
    await client.call("POST", `/leases/${view.id}/release`, {})
    await until("the process group is gone", () => !groupAlive(pgid))
    await until("the env block is gone", () => readFileSync(envFile, "utf8") === "KEEP_ME=1\n")
  })

  test("leases whose holder exits are reaped, and idle ones too", async () => {
    const holder = spawn("sleep", ["30"])
    children.push(holder)
    const held = await client.call<LeaseView>("POST", "/leases", {
      pool: "web",
      holder: { id: "short-lived", pid: holder.pid },
    })
    const idle = await client.call<LeaseView>("POST", "/leases", {
      pool: "web",
      holder: { id: "idler", pid: process.pid },
    })
    assert.equal((await client.call<LeaseView>("GET", `/leases/${held.id}/wait?timeoutMs=8000`)).state, "ready")
    holder.kill("SIGKILL")
    await until(
      "the dead holder's lease is reaped",
      async () => (await client.call<LeaseView>("GET", `/leases/${held.id}`)).state === "released",
    )
    assert.match((await client.call<LeaseView>("GET", `/leases/${held.id}`)).reason ?? "", /holder \(pid \d+\) exited/)
    await until(
      "the idle lease is reaped",
      async () => (await client.call<LeaseView>("GET", `/leases/${idle.id}`)).state === "released",
    )
  })

  test("a daemon restart recovers the running service without launching a duplicate", async () => {
    const lease = await client.call<LeaseView>("POST", "/leases", {
      pool: "web",
      holder: { id: "recover", pid: process.pid },
      keep: true,
    })
    const ready = await client.call<LeaseView>("GET", `/leases/${lease.id}/wait?timeoutMs=8000`)
    const url = ready.outputs!.WEB_URL!
    const first = await (await fetch(url)).text()
    await daemon.close()
    daemon = await startDaemon({ config: daemon.engine.config, socket: daemon.socket })
    const recovered = await client.call<LeaseView>("GET", `/leases/${lease.id}`)
    assert.equal(recovered.state, "ready")
    assert.equal(await (await fetch(url)).text(), first)
    await client.call("POST", `/leases/${lease.id}/release`, {})
  })

  test("a marked process no lease owns is swept", async () => {
    // System executables like /bin/sleep hide their environment on macOS.
    const orphan = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], {
      detached: true,
      env: { ...process.env, LEASEHOLD_INSTANCE: instancePrefix(home, "web") + "-deadbeef" },
    })
    children.push(orphan)
    await until("the orphan is swept", () => !groupAlive(orphan.pid as number))
  })

  test("the MCP server lists tools, leases, and releases over stdio", async () => {
    const mcp = spawn(process.execPath, ["--no-warnings", CLI, "mcp", "--wait-ms", "8000", "--pools", "web"], {
      env: {
        ...process.env,
        LEASEHOLD_HOME: home,
        LEASEHOLD_CONFIG: configPath,
        LEASEHOLD_SOCKET: daemon.socket,
        LEASEHOLD_AUTOSTART: "0",
        LEASEHOLD_HOLDER: "mcp-test",
      },
      stdio: ["pipe", "pipe", "inherit"],
    })
    children.push(mcp)
    const replies = new Map<number, (value: { result?: Record<string, unknown>; error?: unknown }) => void>()
    const notes: string[] = []
    createInterface({ input: mcp.stdout as NodeJS.ReadableStream }).on("line", (line) => {
      const message = JSON.parse(line) as {
        id?: number
        method?: string
        params?: { data?: string }
        result?: Record<string, unknown>
      }
      if (message.id !== undefined) replies.get(message.id)?.(message)
      else if (message.method === "notifications/message") notes.push(message.params?.data ?? "")
    })
    let next = 0
    const rpc = (method: string, params: unknown = {}): Promise<Record<string, unknown>> => {
      next += 1
      const id = next
      mcp.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
      return new Promise((resolve, reject) =>
        replies.set(id, (one) =>
          one.error === undefined ? resolve(one.result ?? {}) : reject(new Error(JSON.stringify(one.error))),
        ),
      )
    }
    const init = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    })
    assert.match(String(init.instructions), /Never start these yourself/)
    mcp.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`)
    const listed = (await rpc("tools/list")).tools as {
      name: string
      inputSchema: { properties: { pool?: { enum?: string[] } } }
    }[]
    assert.deepEqual(
      listed.map((one) => one.name),
      ["lease", "lease_wait", "held", "using", "keep", "release"],
    )
    assert.deepEqual([...(listed[0]?.inputSchema.properties.pool?.enum ?? [])].sort(), ["web"])
    const badPath = await rpc("tools/call", { name: "lease", arguments: { pool: "web", envFile: "/tmp/invalid.txt" } })
    assert.equal(badPath.isError, true)
    const leased = await rpc("tools/call", { name: "lease", arguments: { pool: "web" } })
    const view = (leased.structuredContent as { result: LeaseView }).result
    assert.equal(view.state, "ready")
    assert.equal(view.holder.id, "mcp-test")
    assert.equal(view.holder.pid, process.pid, "the holder is the process that started the MCP server")
    const foreign = await client.call<LeaseView>("POST", "/leases", {
      pool: "web",
      holder: { id: "someone-else", pid: process.pid },
    })
    const refused = await rpc("tools/call", { name: "release", arguments: { lease: foreign.id } })
    assert.equal(refused.isError, true)
    assert.match(JSON.stringify(refused.content), /not yours/)
    await client.call("POST", `/leases/${foreign.id}/release`, {})
    const released = await rpc("tools/call", { name: "release", arguments: { lease: view.id } })
    assert.match(JSON.stringify(released.content), /was released/)
    mcp.stdin?.end()
  })

  test("the guard refuses a pool's direct launch and leaves leasehold alone", async () => {
    const run = (args: string[], input: string | null = null): Promise<{ code: number; out: string; err: string }> =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, ["--no-warnings", CLI, ...args], {
          env: { ...process.env, LEASEHOLD_CONFIG: configPath, LEASEHOLD_HOME: home },
        })
        let out = ""
        let err = ""
        child.stdout.on("data", (d: Buffer) => (out += d))
        child.stderr.on("data", (d: Buffer) => (err += d))
        child.on("close", (code) => resolve({ code: code ?? -1, out, err }))
        child.stdin.end(input ?? "")
      })
    const denied = await run(
      ["guard"],
      JSON.stringify({ tool_name: "Bash", tool_input: { command: "serve-web --port 9" } }),
    )
    assert.equal(JSON.parse(denied.out).hookSpecificOutput.permissionDecision, "deny")
    assert.match(JSON.parse(denied.out).hookSpecificOutput.permissionDecisionReason, /web pool/)
    assert.equal((await run(["guard"], JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }))).out, "")
    assert.equal((await run(["guard", "--command", "serve-web"])).code, 2)
    assert.equal((await run(["guard", "--command", "leasehold lease web"])).code, 0)
  })

  test("the shell hook says that its holder is at work, and never waits for a Leasehold that does not answer", async () => {
    const hook = JSON.parse(readFileSync(new URL("../adapters/claude-code/settings.json", import.meta.url), "utf8")).hooks
      .PreToolUse[0].hooks[0].command as string
    assert.match(hook, /^leasehold guard --holder /)
    const guard = async (env: NodeJS.ProcessEnv): Promise<number> => {
      const from = performance.now()
      const args = ["--no-warnings", CLI, ...hook.split(" ").slice(1, 3), "hooked"]
      const child = spawn(process.execPath, args, { env: { ...process.env, LEASEHOLD_CONFIG: configPath, ...env } })
      child.stdin.end(JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }))
      const [code] = await once(child, "close")
      assert.equal(code, 0)
      return performance.now() - from
    }
    const { id } = await client.call<LeaseView>("POST", "/leases", {
      pool: "web",
      holder: { id: "hooked", pid: process.pid },
    })
    await client.call("GET", `/leases/${id}/wait?timeoutMs=8000`)
    const lease = daemon.engine.lease(id)
    const before = lease.usedAt
    // On a busy machine a word can come too late. It is said again before the next command.
    await until("the holder is heard", async () => {
      await guard({ LEASEHOLD_HOME: home, LEASEHOLD_SOCKET: daemon.socket })
      return lease.usedAt > before
    })
    // Under Tend the bridge speaks for its guest, and nobody else does.
    const spoken = lease.usedAt
    const work = listenAtWork(home, "hooked")
    const told = work.last()
    await guard({ LEASEHOLD_HOME: home, LEASEHOLD_SOCKET: daemon.socket, LEASEHOLD_TEND_SOCKET: join(home, "tend.sock") })
    assert.ok(work.last() > told)
    assert.equal(lease.usedAt, spoken)
    work.close()
    await client.call("POST", `/leases/${id}/release`, {})
    // One that takes the connection and says nothing, and none at all, which must not start one.
    const silent = createServer(() => undefined)
    const mute = join(home, "mute.sock")
    await new Promise<void>((resolve) => silent.listen(mute, resolve))
    const none = join(home, "nobody")
    const times = [
      await guard({ LEASEHOLD_HOME: none }),
      await guard({ LEASEHOLD_HOME: home, LEASEHOLD_SOCKET: mute }),
    ]
    silent.close()
    assert.ok(times[1]! < times[0]! + 1_000, times.join())
    assert.ok(!existsSync(none), "a command starts no Leasehold")
  })

  test(
    "a real Chrome is leased over CDP and gone, with every child, after release",
    { skip: findChrome() === null ? "no Chrome on this machine" : false },
    async () => {
      const asked = await client.call<LeaseView>("POST", "/leases", {
        pool: "chrome",
        holder: { id: "browser-user", pid: process.pid },
      })
      const view = await client.call<LeaseView>("GET", `/leases/${asked.id}/wait?timeoutMs=25000`, undefined, 30_000)
      assert.equal(view.state, "ready", view.message)
      const version = (await (await fetch(`${view.outputs?.CDP_URL}/json/version`)).json()) as {
        webSocketDebuggerUrl: string
      }
      assert.match(version.webSocketDebuggerUrl, /^ws:\/\/127.0.0.1:\d+\/devtools\/browser\//)
      assert.match(view.message, /connectOverCDP/)
      const pgid = daemon.engine.state.instances[daemon.engine.lease(view.id).instance as string]?.pgid as number
      await client.call("POST", `/leases/${view.id}/release`, {})
      await until("every Chrome process of the lease is gone", () => !groupAlive(pgid), 10_000)
    },
  )
})

test("shutdown keeps the state lock until the last sweep has completed", async () => {
  const home = mkdtempSync(join(tmpdir(), "lh-drain-"))
  const config = parseConfig({ tickMs: 50 }, home)
  let begin!: () => void
  let finish!: () => void
  const started = new Promise<void>((resolve) => {
    begin = resolve
  })
  const released = new Promise<void>((resolve) => {
    finish = resolve
  })
  const daemon = await startDaemon({
    config,
    runner: {
      ...systemRunner(),
      async marked() {
        begin()
        await released
        return new Map()
      },
    },
  })
  try {
    await started
    const stopping = daemon.close()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await assert.rejects(startDaemon({ config }), AlreadyRunning)
    finish()
    await stopping
    const successor = await startDaemon({ config })
    await successor.close()
  } finally {
    finish()
    await daemon.close()
    rmSync(home, { recursive: true, force: true })
  }
})
