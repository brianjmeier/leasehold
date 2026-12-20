import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"

test("supervised MCP serializes reservations, rejects stale completions and survives a worker restart", async () => {
  const home = mkdtempSync(join(tmpdir(), "lh-worker-"))
  const open = async () => {
    const c = new Client({ name: "test-supervisor", version: "1" })
    await c.connect(
      new StdioClientTransport({
        command: fileURLToPath(new URL("../bin/leasehold", import.meta.url)),
        args: ["mcp", "--supervised"],
        env: { LEASEHOLD_HOME: home, LEASEHOLD_TEND_SOCKET: join(home, "never-connect.sock"), PATH: process.env.PATH! },
      }),
    )
    return c
  }
  let c = await open()
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await c.callTool({ name, arguments: { pool: "test", ...args } })
    assert.ok(!result.isError)
    return (
      result.structuredContent as {
        result: {
          record?: { block: number; state: { kind: string } }
          revision: number
          conflict?: boolean
          records: Record<string, { kept: boolean }>
        }
      }
    ).result
  }
  try {
    await call("pool_open")
    for (const owner of ["a", "b"])
      await call("lease", { owner, fields: { needs: "db" }, workdir: join(home, owner), wanted: "revision" })
    const old = await call("held")
    const claim = (owner: string) => call("driver_claim", { owner, limit: 1, slots: 10 })
    const [a, b] = await Promise.all([claim("a"), claim("b")])
    assert.equal(a.record?.block, 0)
    assert.equal(b.record, null)
    assert.equal((await call("driver_publish", { revision: old.revision, records: {} })).conflict, true)
    await call("keep", { owner: "a", kept: true })
    await c.close()
    c = await open()
    await call("pool_open", { records: {} })
    assert.equal((await call("held")).records.a?.kept, true)
    assert.equal((await call("release", { owner: "a" })).record?.state.kind, "leaving")
    assert.equal((await claim("b")).record?.block, 1)
    assert.equal(existsSync(join(home, "daemon.log")), false)
    assert.equal(existsSync(join(home, "leasehold.sock")), false)
  } finally {
    await c.close()
    rmSync(home, { recursive: true, force: true })
  }
})
