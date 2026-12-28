import assert from "node:assert/strict"
import { test } from "node:test"
import { availableMb, systemRoom } from "../src/system/room.ts"

test("free memory is what Linux says it could still give, and unknown elsewhere", () => {
  assert.equal(availableMb("MemTotal:       65838236 kB\nMemAvailable:   51700228 kB\n"), 50_488)
  assert.equal(availableMb(""), null)
  assert.equal(systemRoom().cores >= 1, true)
  assert.equal(systemRoom().memoryFreeMb === null, process.platform !== "linux")
})
