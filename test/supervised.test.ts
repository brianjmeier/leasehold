import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import type { State } from "../src/standalone/engine/index.ts"

const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await delay(50)
  }
  assert.fail("not in time: " + what)
}

test("supervised and standalone share tools, ownership, queue and live-process recovery", async () => {
  const home = mkdtempSync(join(tmpdir(), "lh-worker-"))
  const config = join(home, "config.json")
  writeFileSync(
    config,
    JSON.stringify({
      pools: {
        test: {
          maxRunning: 1,
          variants: {
            plain: {
              start: [
                process.execPath,
                "-e",
                "require('node:http').createServer((q,r)=>r.end('test')).listen(+process.argv[1],'127.0.0.1')",
                "{port}",
              ],
              ready: { tcp: "127.0.0.1:{port}" },
              outputs: { URL: "http://127.0.0.1:{port}" },
            },
          },
        },
      },
    }),
  )
  const open = async () => {
    const c = new Client({ name: "test-supervisor", version: "1" })
    await c.connect(
      new StdioClientTransport({
        command: fileURLToPath(new URL("../bin/leasehold", import.meta.url)),
        args: ["mcp", "--supervised"],
        env: {
          LEASEHOLD_CONFIG: config,
          LEASEHOLD_HOME: home,
          LEASEHOLD_TEND_SOCKET: join(home, "never-connect.sock"),
          PATH: process.env.PATH!,
        },
      }),
    )
    return c
  }
  let c = await open()
  const call = async (owner: string, name: string, args: Record<string, unknown> = {}, host: object = {}) => {
    const result = await c.callTool({
      name,
      arguments: args,
      _meta: { "leasehold.dev/host": { owner, pool: "test", launch: { workspace: home }, ...host } },
    })
    assert.ok(!result.isError, JSON.stringify(result.content))
    return (result.structuredContent as { result: unknown }).result as import("../src/contracts/leases.ts").LeaseView
  }
  try {
    assert.deepEqual((await c.listTools()).tools.map((t) => t.name).sort(), [
      "held",
      "keep",
      "lease",
      "lease_wait",
      "release",
      "using",
    ])
    const a = await call("a", "lease", { pool: "test", waitMs: 7000 })
    assert.equal(a.state, "ready")
    const b = await call("b", "lease", { pool: "test" })
    for (const host of [{ owner: "guest", temporary: true }, { owner: "board", summary: true }])
      await c.callTool({ name: "held", arguments: {}, _meta: { "leasehold.dev/host": { ...host, pool: "test" } } })
    assert.equal(b.state, "queued")
    const denied = await c.callTool({
      name: "release",
      arguments: { lease: a.id },
      _meta: { "leasehold.dev/host": { owner: "b" } },
    })
    assert.equal(denied.isError, true)
    await call("a", "keep", { lease: a.id, keep: true })
    await until(() => {
      const { named } = JSON.parse(readFileSync(join(home, "state.json"), "utf8")) as { named?: object }
      return JSON.stringify(Object.keys(named ?? {})) === '["a","b"]'
    }, "the host vouches for the holders it names, and not for a guest or the board")
    await c.close()
    c = await open()
    const again = await call("a", "lease", { pool: "test", waitMs: 7000 })
    assert.equal(again.id, a.id)
    assert.equal(again.keep, true)
    assert.deepEqual(again.outputs, a.outputs)
    await call("a", "release", { lease: a.id })
    assert.equal((await call("b", "lease_wait", { lease: b.id, waitMs: 8000 })).state, "ready")
    await call("b", "release", { all: true })
    await until(() => {
      const { instances } = JSON.parse(readFileSync(join(home, "state.json"), "utf8")) as State
      return Object.values(instances).every((one) => one.state === "stopped")
    }, "what b held has stopped")
    const held = await call("a", "lease", { pool: "test" }, { full: { loadPerCore: 0, memoryFreeMb: 0 } })
    assert.match(held.message, /too little of its processor free/)
    // A word that makes no sense changes nothing.
    await call("a", "lease_wait", { lease: held.id, waitMs: 100 }, { full: { loadPerCore: "0" } })
    await c.close()
    c = await open()
    assert.equal((await call("a", "lease", { pool: "test" })).state, "queued")
    const free = await call("a", "lease_wait", { lease: held.id, waitMs: 9000 }, { full: null })
    assert.equal(free.state, "ready")
    assert.equal(existsSync(join(home, "daemon.log")), false)
    assert.equal(existsSync(join(home, "leasehold.sock")), false)
  } finally {
    for (const owner of ["a", "b"]) await call(owner, "release", { all: true }).catch(() => {})
    await c.close()
    rmSync(home, { recursive: true, force: true })
  }
})
