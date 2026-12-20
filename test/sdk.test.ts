import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { parseConfig } from "../src/standalone/config.ts"
import { startDaemon } from "../src/standalone/daemon.ts"
import type { LeaseView } from "../src/standalone/engine/index.ts"

test("two SDK clients share a process and respect holder and pool limits", async () => {
  const home = mkdtempSync(join(tmpdir(), "lh-sdk-"))
  const pool = {
    mode: "shared",
    maxRunning: 1,
    variants: {
      plain: {
        start: [
          process.execPath,
          "-e",
          "require('http').createServer((q,r)=>r.end('ok')).listen(+process.argv[1],'127.0.0.1')",
          "{port}",
        ],
        ready: { tcp: "127.0.0.1:{port}" },
        outputs: { URL: "http://127.0.0.1:{port}" },
      },
    },
  }
  const daemon = await startDaemon({
    config: parseConfig({ builtins: false, pools: { web: pool, hidden: pool } }, home),
    socket: join(home, "lh.sock"),
  })
  const clients: Client[] = []
  async function open(holder: string) {
    const client = new Client({ name: "leasehold-test", version: "1" })
    clients.push(client)
    await client.connect(
      new StdioClientTransport({
        command: fileURLToPath(new URL("../bin/leasehold", import.meta.url)),
        args: ["mcp", "--holder", holder, "--pools", "web"],
        env: {
          PATH: process.env.PATH!,
          LEASEHOLD_HOME: home,
          LEASEHOLD_SOCKET: daemon.socket,
          LEASEHOLD_AUTOSTART: "0",
        },
      }),
    )
    return client
  }
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args })
    assert.ok(!result.isError, JSON.stringify(result.content))
    return (result.structuredContent as { result: unknown }).result
  }
  try {
    const [a, b] = await Promise.all([open("a"), open("b")])
    assert.equal((await a.listTools()).tools.length, 6)
    const hidden = daemon.engine.ask({ pool: "hidden", holder: { id: "a", pid: process.pid, label: null } })
    const [first, second] = (await Promise.all([a, b].map((c) => call(c, "lease", { pool: "web" })))) as [
      LeaseView,
      LeaseView,
    ]
    assert.equal(first.state, "ready")
    assert.equal(first.port, second.port)
    assert.notEqual(first.id, second.id)
    assert.equal(((await call(a, "held")) as LeaseView[]).length, 1)
    for (const lease of [hidden.id, second.id]) {
      assert.equal((await a.callTool({ name: "release", arguments: { lease } })).isError, true)
    }
    await call(a, "release", { all: true })
    assert.equal(daemon.engine.list({ holder: "a" })[0]?.id, hidden.id)
    assert.equal(await (await fetch(second.outputs!.URL!)).text(), "ok")
    await call(b, "release", { lease: second.id })
  } finally {
    await Promise.all(clients.map((c) => c.close()))
    for (const lease of daemon.engine.list()) daemon.engine.release(lease.id)
    for (let i = 0; i < 100 && daemon.engine.pools().some((p) => p.running); i++) await delay(100)
    await daemon.close()
    rmSync(home, { recursive: true, force: true })
  }
})
