import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"

type Row = { readonly id: string; readonly state: string; readonly position: number | null }

const worker = async (home: string) => {
  const client = new Client({ name: "test-supervisor", version: "1" })
  await client.connect(
    new StdioClientTransport({
      command: fileURLToPath(new URL("../bin/leasehold", import.meta.url)),
      args: ["mcp", "--supervised"],
      env: { LEASEHOLD_CONFIG: join(home, "none.json"), LEASEHOLD_HOME: home, PATH: process.env.PATH! },
    }),
  )
  return client
}

test("a slot left by a worker that was closed is ended by the next one", async () => {
  const home = mkdtempSync(join(tmpdir(), "lh-commands-"))
  const slots = () =>
    execFileSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8" })
      .split("\n")
      .filter((row) => row.includes("setInterval(() => {}, 1 << 30)"))
      .map((row) => Number(row.trim().split(" ")[0]))
  const before = slots()
  const meta = { "leasehold.dev/host": { owner: "fern", pool: "commands", limit: 2, launch: { workspace: home } } }
  const first = await worker(home)
  await first.callTool({ name: "lease", arguments: { pool: "commands", waitMs: 5_000 }, _meta: meta })
  const made = slots().filter((pid) => !before.includes(pid))
  await first.close()
  const second = await worker(home)
  try {
    await second.callTool({ name: "release", arguments: { all: true }, _meta: meta })
    for (let i = 0; i < 100 && slots().some((pid) => made.includes(pid)); i++) await delay(100)
    assert.equal(made.length, 1)
    assert.deepEqual(
      slots().filter((pid) => made.includes(pid)),
      [],
    )
  } finally {
    await second.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("a supervised worker lets so many heavy commands run at once, keeps the rest in line and hands a slot on when it is given back", async () => {
  const home = mkdtempSync(join(tmpdir(), "lh-commands-"))
  const client = await worker(home)
  const call = async (owner: string, name: string, args: Record<string, unknown> = {}): Promise<Row> => {
    const answer = await client.callTool({
      name,
      arguments: args,
      _meta: { "leasehold.dev/host": { owner, pool: "commands", limit: 2, launch: { workspace: home } } },
    })
    assert.notEqual(answer.isError, true, JSON.stringify(answer.content))
    const { result } = answer.structuredContent as { result: Row | readonly Row[] }
    return (Array.isArray(result) ? result.at(-1) : result) as Row
  }
  const until = async (owner: string, state: string): Promise<Row> => {
    for (let i = 0; i < 100; i++) {
      const row = await call(owner, "held")
      if (row?.state === state) return row
      await delay(50)
    }
    throw new Error(`${owner} was never ${state}`)
  }
  try {
    for (const owner of ["fern", "moss", "sorrel", "sedge"]) await call(owner, "lease", { pool: "commands" })
    await until("fern", "ready")
    await until("moss", "ready")
    assert.deepEqual(
      [await until("sorrel", "queued"), await until("sedge", "queued")].map((row) => row.position),
      [1, 2],
    )
    await call("fern", "release", { all: true })
    await until("sorrel", "ready")
    assert.equal((await until("sedge", "queued")).position, 1)
  } finally {
    for (const owner of ["fern", "moss", "sorrel", "sedge"]) await call(owner, "release", { all: true }).catch(() => {})
    await client.close()
    rmSync(home, { recursive: true, force: true })
  }
})
