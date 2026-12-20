import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"

test("a Git installation under node_modules launches and shuts down its own daemon", async () => {
  const home = mkdtempSync(join(tmpdir(), "lh-bin-"))
  const root = join(home, "node_modules", "leasehold")
  for (const item of ["package.json", "bin", "src"])
    cpSync(new URL("../" + item, import.meta.url), join(root, item), { recursive: true })
  const socket = join(home, "test.sock")
  const cli = (...args: string[]) =>
    execFileSync(join(root, "bin", "leasehold"), args, {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        LEASEHOLD_HOME: home,
        LEASEHOLD_CONFIG: join(home, "config.json"),
        LEASEHOLD_SOCKET: socket,
      },
    })
  try {
    assert.match(cli("help", "--env-file", join(home, ".env")), /leasehold mcp/)
    assert.equal(JSON.parse(cli("pools", "--json"))[0].name, "chrome")
  } finally {
    cli("stop")
    for (let i = 0; i < 50 && existsSync(socket); i++) await delay(100)
    assert.ok(!existsSync(socket))
    rmSync(home, { recursive: true, force: true })
  }
})
