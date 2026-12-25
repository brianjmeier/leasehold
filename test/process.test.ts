import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { processes } from "../src/system/process.ts"

test("a process reads the same each time, wherever the machine is, and not like another", async () => {
  const other = spawn("sleep", ["30"])
  await once(other, "spawn")
  const pids = [process.pid, other.pid!]
  const first = await processes(pids)
  assert.equal(first.size, 2)
  const zone = process.env.TZ
  process.env.TZ = "Asia/Tokyo"
  try {
    await delay(1_100)
    assert.deepEqual(await processes(pids), first)
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
  const ended = once(other, "close")
  other.kill("SIGKILL")
  await ended
  assert.deepEqual([...(await processes(pids)).keys()], [process.pid])
  assert.equal((await processes([])).size, 0)
})
