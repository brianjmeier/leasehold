import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { hearAtWork } from "../src/system/at-work.ts"
import { tendService } from "../src/tend/service.ts"
import type { Session } from "../src/tend/session.ts"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"

const command = fileURLToPath(new URL("../bin/leasehold", import.meta.url))
test("explicit Tend mode never falls back to a standalone daemon", () => {
  const home = mkdtempSync(join(tmpdir(), "lh-none-"))
  try {
    const child = spawnSync(command, ["mcp", "--tend"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: home, LEASEHOLD_HOME: home },
    })
    assert.notEqual(child.status, 0)
    assert.match(child.stderr, /Tend build/)
    assert.equal(existsSync(join(home, "daemon.log")), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

for (const attached of [true, false])
  test(
    "Tend bridge uses " +
      (attached ? "a native credential and preserves the Tendy's lease" : "a bounded external session and closes it"),
    async () => {
      const home = mkdtempSync(join(tmpdir(), "lh-bridge-"))
      const socket = join(home, "daemon.sock")
      mkdirSync(join(home, "credentials"))
      writeFileSync(join(home, "credentials/leasehold"), "local-bridge")
      const actions: string[] = []
      const server = createServer(async (req, res) => {
        assert.equal(req.url, "/v1/mcp")
        let text = ""
        for await (const chunk of req) text += chunk
        const { id, method, params } = JSON.parse(text)
        assert.equal(params._meta["leasehold.dev/session"], true)
        const input = { ...params.arguments, action: method === "initialize" ? "open" : params.name }
        actions.push(input.action)
        assert.equal(
          req.headers.authorization,
          "Bearer " + (attached ? "native" : input.action === "open" ? "local-bridge" : "session"),
        )
        assert.equal(input.owner, undefined)
        const send = (data: unknown) =>
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: input.action === "open" ? { _meta: data } : { structuredContent: data },
            }),
          )
        if (input.action === "open")
          return send({
            attached,
            ticket: attached ? undefined : "session",
            pools: [{ name: "chrome", variants: ["headless", "headed"] }],
          })
        if (input.action === "close") return send({})
        if (input.action === "lease") assert.equal(input.needs, attached ? "headed" : "headless")
        send({
          lease: {
            kind: "ready",
            spec: { needs: attached ? "headed" : "headless" },
            connect: { cdpUrl: "http://127.0.0.1:19222", wsEndpoint: "ws://127.0.0.1:19222/test" },
          },
        })
      })
      await new Promise<void>((resolve) => server.listen(socket, resolve))
      const client = new Client({ name: "smoke", version: "1" })
      try {
        await client.connect(
          new StdioClientTransport({
            command,
            args: ["mcp", "--tend"],
            env: {
              PATH: process.env.PATH!,
              LEASEHOLD_TEND_SOCKET: socket,
              LEASEHOLD_HOME: home,
              ...(attached ? { TEND_TENDY_TOKEN: "native" } : {}),
            },
          }),
        )
        const tools = (await client.listTools()).tools
        assert.equal(tools.length, 6)
        const description = tools.find((tool) => tool.name === "lease")?.description
        assert.match(description ?? "", /default headless/)
        assert.doesNotMatch(description ?? "", /undefined/)
        const invalid = await client.callTool({ name: "lease", arguments: { pool: "chrome", waitMs: -1 } })
        assert.equal(invalid.isError, true)
        assert.deepEqual(actions, ["open"])
        const result = await client.callTool({ name: "lease", arguments: { pool: "chrome" } })
        assert.equal(result.isError, false)
        assert.match(JSON.stringify(result.structuredContent), /CDP_WS_ENDPOINT/)
        assert.doesNotMatch(JSON.stringify(result), /Bearer|local-bridge/)
        if (attached)
          assert.equal(
            (await client.callTool({ name: "lease", arguments: { pool: "chrome", variant: "headless" } })).isError,
            true,
          )
        await client.close()
        assert.equal(actions.includes("close"), !attached)
        assert.equal(actions.includes("release"), false)
        assert.equal(existsSync(join(home, "daemon.log")), false)
      } finally {
        await client.close()
        await new Promise<void>((resolve) => server.close(() => resolve()))
        rmSync(home, { recursive: true, force: true })
      }
    },
  )

test("the bridge speaks for its guest after a hook did, and Tend alone for its own Tendy", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "lh-work-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bridge = async (attached: boolean, holder: string) => {
    const said: string[] = []
    let kind: "ready" | "stopped" = "ready"
    const session = {
      attached,
      closed: false,
      pools: ["chrome", "supabase"].map((name) => ({ name, variants: ["db"], defaultVariant: "db", description: "" })),
      peek: async () => ({ kind, needs: "db", connect: {} }),
      lease: async () => ({ kind, needs: "db", connect: {} }),
      using: async (pool: string) => void said.push(pool),
      release: async () => undefined,
      keep: async () => undefined,
      close: async () => undefined,
    }
    const service = tendService(session as unknown as Session, { id: holder, pid: null, label: null }, home)
    await service.ask({ pool: "supabase", holder: { id: holder, pid: null, label: null } })
    return { said, service, stops: () => (kind = "stopped") }
  }
  const [guest, other, native] = [await bridge(false, "a"), await bridge(false, "b"), await bridge(true, "a")]
  const all = [guest, other, native]
  const listen = () => Promise.all(all.map((one) => one.service.listen()))
  await listen()
  assert.deepEqual(all.map((one) => one.said), [[], [], []], "nobody worked yet")
  hearAtWork(home, "a", Date.now() + 5 * 60_000)
  await listen()
  await listen()
  assert.deepEqual(all.map((one) => one.said), [["supabase"], [], []], "once, and only for what it holds")
  guest.stops()
  hearAtWork(home, "a", Date.now() + 10 * 60_000)
  await listen()
  assert.deepEqual(guest.said, ["supabase"], "work elsewhere starts no stopped lease again")
  await Promise.all(all.map((one) => one.service.close()))
  hearAtWork(home, "a")
  assert.deepEqual(readdirSync(join(home, "at-work")), [])
})

test("the bridge passes on that a guest's project changed", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "lh-changed-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const held = { kind: "ready", needs: "db", connect: {}, projectChanged: true }
  const session = {
    attached: false,
    pools: [{ name: "supabase", variants: ["db"], defaultVariant: "db", description: "" }],
    peek: async () => held,
    lease: async () => held,
    using: async () => undefined,
    close: async () => undefined,
  }
  const holder = { id: "a", pid: null, label: null }
  const service = tendService(session as unknown as Session, holder, home)
  const { id } = await service.ask({ pool: "supabase", holder })
  for (const view of [await service.get(id), await service.using(id), (await service.list())[0]!]) {
    assert.equal(view.projectChanged, true)
    assert.match(view.message, new RegExp(`project changed since.*release lease ${id}.*deletes this database`))
  }
  held.projectChanged = false
  assert.doesNotMatch((await service.get(id)).message, /project changed/)
  await service.close()
})
