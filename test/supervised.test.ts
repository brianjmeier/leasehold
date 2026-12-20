import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"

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
  const call = async (owner: string, name: string, args: Record<string, unknown> = {}) => {
    const result = await c.callTool({
      name,
      arguments: args,
      _meta: { "leasehold.dev/host": { owner, pool: "test", launch: { workspace: home } } },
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
    assert.equal(b.state, "queued")
    const denied = await c.callTool({
      name: "release",
      arguments: { lease: a.id },
      _meta: { "leasehold.dev/host": { owner: "b" } },
    })
    assert.equal(denied.isError, true)
    await call("a", "keep", { lease: a.id, keep: true })
    await c.close()
    c = await open()
    const again = await call("a", "lease", { pool: "test", waitMs: 7000 })
    assert.equal(again.id, a.id)
    assert.equal(again.keep, true)
    assert.deepEqual(again.outputs, a.outputs)
    await call("a", "release", { lease: a.id })
    assert.equal((await call("b", "lease_wait", { lease: b.id, waitMs: 8000 })).state, "ready")
    assert.equal(existsSync(join(home, "daemon.log")), false)
    assert.equal(existsSync(join(home, "leasehold.sock")), false)
  } finally {
    for (const owner of ["a", "b"]) await call(owner, "release", { all: true }).catch(() => {})
    await c.close()
    rmSync(home, { recursive: true, force: true })
  }
})
