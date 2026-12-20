import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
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
