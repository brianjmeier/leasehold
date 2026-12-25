import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"

const read = (path: string) => readFileSync(new URL("../" + path, import.meta.url), "utf8")

test("the quick start and optional host guide match their client configurations", () => {
  for (const [guide, claude, opencode, args] of [
    ["README.md", "claude-code/mcp.json", "opencode/opencode.json", ["mcp"]],
    ["docs/tend.md", "tend/mcp.json", "tend/opencode.json", ["mcp", "--tend"]],
  ] as const) {
    const text = read(guide)
    const snippet = text.split("```json\n")[1]?.split("\n```")[0]
    assert.ok(snippet)
    assert.deepEqual(JSON.parse(snippet), JSON.parse(read("adapters/" + claude)))
    assert.deepEqual(JSON.parse(snippet).mcpServers.leasehold, { command: "leasehold", args })
    const command = JSON.parse(read("adapters/" + opencode)).mcp.servers.leasehold.command
    assert.deepEqual(command, ["leasehold", ...args])
    assert.equal(
      text.match(/codex mcp add leasehold -- [^`\n]+/)?.[0],
      "codex mcp add leasehold -- " + command.join(" "),
    )
  }
})

test("Pi loads the extension and only follows local events for standalone pools", () => {
  const adapter = new URL("../adapters/pi/leasehold.ts", import.meta.url)
  const hooks = (env: NodeJS.ProcessEnv) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import extension from ${JSON.stringify(adapter.href)}
     const names = []
     extension({ on(name) { names.push(name) } })
     console.log(JSON.stringify(names))`,
        ],
        { encoding: "utf8", env: { PATH: process.env.PATH, ...env } },
      ),
    )
  assert.deepEqual(hooks({ LEASEHOLD_HOME: "/standalone" }), ["tool_call", "session_start", "session_shutdown"])
  assert.deepEqual(hooks({ LEASEHOLD_TEND_SOCKET: "/tend/daemon.sock" }), ["tool_call"])
})

test("Pi says that its agent is at work before each tool, without the tool waiting for it", async () => {
  const home = mkdtempSync(join(tmpdir(), "lh-pi-"))
  const heard: string[] = []
  // It answers nobody.
  const server = createServer((req) => void heard.push(req.method + " " + decodeURIComponent(req.url!)))
  const socket = join(home, "s.sock")
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  const adapter = new URL("../adapters/pi/leasehold.ts", import.meta.url)
  const script = `import extension from ${JSON.stringify(adapter.href)}
    let call
    extension({ on(name, does) { if (name === "tool_call") call = does } })
    const from = performance.now()
    await call({ toolName: "edit", input: {} })
    console.log(performance.now() - from)`
  const env = { PATH: process.env.PATH, LEASEHOLD_HOME: home, LEASEHOLD_SOCKET: socket, LEASEHOLD_HOLDER: "pi:1" }
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { env })
    assert.ok(Number(stdout) < 50, stdout)
    assert.deepEqual(heard, ["POST /holders/pi:1/using"])
  } finally {
    server.closeAllConnections()
    server.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("Pi shows the question and what ended without waking a session that rests", async () => {
  const home = mkdtempSync(join(tmpdir(), "lh-pi-"))
  const kinds = ["ready", "asked", "stopped", "reaped", "released", "failed", "killed"]
  let given = false
  const server = createServer((req, res) => {
    const { searchParams } = new URL(req.url!, "http://pi")
    if (searchParams.get("since") === "999999999999") return res.end('{"seq":0,"events":[]}')
    if (given) return
    given = true
    res.end(JSON.stringify({ seq: 9, events: kinds.map((kind) => ({ kind, message: kind })) }))
  })
  const socket = join(home, "s.sock")
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  const adapter = new URL("../adapters/pi/leasehold.ts", import.meta.url)
  const script = `import extension from ${JSON.stringify(adapter.href)}
    const does = {}, wakes = [], shows = []
    extension({
      on(name, call) { does[name] = call },
      sendUserMessage(text) { wakes.push(text.split(" ").at(-1)) },
      sendMessage(message, options) { (options?.triggerTurn ? wakes : shows).push(message.content.split(" ").at(-1)) },
    })
    await does.session_start()
    setTimeout(() => { console.log(JSON.stringify({ wakes, shows })); process.exit(0) }, 300)`
  const env = { PATH: process.env.PATH, LEASEHOLD_HOME: home, LEASEHOLD_SOCKET: socket }
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { env })
    assert.deepEqual(JSON.parse(stdout), {
      wakes: ["ready", "failed", "killed"],
      shows: ["asked", "stopped", "reaped", "released"],
    })
  } finally {
    server.closeAllConnections()
    server.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("every client badge links to a setup guide with a working example", () => {
  const html = read("site/index.html").split('class="wrap clients"')[1]!.split("</div>")[0]!
  assert.match(
    html,
    /<p><a href="https:\/\/github\.com\/brianjmeier\/leasehold\/tree\/main\/adapters#readme"[^>]*>Works with<\/a>/,
  )
  const links = [...html.matchAll(/<a href="([^"]+)">([\s\S]*?)<\/a>/g)]
  const guides = [
    ["Claude Code", "claude-code"],
    ["Codex", "codex"],
    ["OpenCode", "opencode"],
    ["Pi", "pi"],
    ["+ other MCP clients", ""],
  ] as const
  assert.equal(links.length, guides.length)
  for (const [i, [client, path]] of guides.entries()) {
    const [, href, contents] = links[i]!
    const folder = "adapters" + (path ? "/" + path : "")
    assert.equal(contents!.replace(/<[^>]+>/g, "").trim(), client)
    assert.equal(href, "https://github.com/brianjmeier/leasehold/tree/main/" + folder + "#readme")
    const guide = read(folder + "/README.md")
    assert.match(guide, /Give this to your agent/)
    assert.match(guide, /held/)
    assert.match(guide, /leasehold mcp|args.*"mcp"/)
  }
  assert.deepEqual(JSON.parse(read("adapters/pi/mcp.json")), JSON.parse(read("adapters/claude-code/mcp.json")))
  assert.ok(read("adapters/codex/README.md").includes(read("adapters/codex/config.toml").trim()))
})
