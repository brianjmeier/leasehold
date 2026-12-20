import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { test } from "node:test"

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
