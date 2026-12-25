import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { test } from "node:test"
import type { Instance } from "../src/standalone/engine/index.ts"
import { systemRunner } from "../src/standalone/runner.ts"
import { memoryOn, type MemoryMachine } from "../src/system/memory.ts"

const MB = 1024
const HOLDS_300_MB = "globalThis.a = new Uint8Array(3e8 * 1.1).fill(1); console.log(1); setInterval(() => {}, 1000)"

// A group of processes that share most of what each has mapped, beside one that is no part of it.
const PS = "  10   10\n  11   10\n  12   10\n  99   99\n"

const linux = (files: Record<string, string>): MemoryMachine => ({
  platform: "linux",
  now: () => 0,
  read: async (path) => files[path] ?? Promise.reject(new Error("EACCES")),
  run: async (program) => (program === "ps" ? PS : ""),
})
const rollup = (pssMb: number, swapMb = 0) =>
  `5581e000-7ffd9000 ---p 00000000 00:00 0 [rollup]\nRss: ${900 * MB} kB\nPss: ${pssMb * MB} kB\nPss_Dirty: 4 kB\nSwap: ${300 * MB} kB\nSwapPss: ${swapMb * MB} kB\n`
const status = (parent: number, anonMb: number, swapMb = 0) =>
  `Name: chrome\nPPid:\t${parent}\nVmRSS:\t${900 * MB} kB\nRssAnon:\t${anonMb * MB} kB\nRssFile:\t${700 * MB} kB\nVmSwap:\t${swapMb * MB} kB\n`

test("on Linux shared memory counts once for a group, and what was swapped out still counts", async () => {
  const memory = memoryOn(
    linux({
      "/proc/10/smaps_rollup": rollup(200),
      "/proc/11/smaps_rollup": rollup(150, 50),
      "/proc/12/smaps_rollup": rollup(74),
      "/proc/99/smaps_rollup": rollup(5000),
    }),
  )
  assert.equal(await memory.groupMb(10), 474)
})

test("a process Linux does not let us read counts with what it wrote itself, never with what it shares", async () => {
  const files = {
    "/proc/10/smaps_rollup": rollup(200),
    "/proc/10/status": status(1, 60),
    "/proc/11/status": status(10, 1000, 2000),
    "/proc/12/status": status(10, 60),
  }
  assert.equal(await memoryOn(linux(files)).groupMb(10), 200 + (3000 - 60) + 0, "a runaway still shows")
})

test("a group nothing can be read of has no measure", async () => {
  assert.equal(await memoryOn(linux({})).groupMb(10), null)
  assert.equal(await memoryOn(linux({})).groupMb(77), null)
})

test("on macOS each process counts with its physical footprint, read at most twice a minute", async () => {
  let now = 0
  let reads = 0
  let bytes = 100 * MB * MB
  const memory = memoryOn({
    platform: "darwin",
    now: () => now,
    read: async () => Promise.reject(new Error("ENOENT")),
    run: async (program, args) => {
      if (program === "ps") return PS
      reads += 1
      assert.deepEqual(args.slice(-3), ["10", "11", "12"])
      return args
        .slice(-3)
        .filter((pid) => pid !== "12")
        .map((pid) => `Chrome Helper (GPU) [${pid}]: 64-bit    Footprint: ${bytes} B (16384 bytes per page)\n    phys_footprint: 1 B\n`)
        .join("")
    },
  })
  assert.equal(await memory.groupMb(10), 200)
  bytes *= 20
  now += 20_000
  assert.equal(await memory.groupMb(10), 200)
  assert.equal(reads, 1)
  now += 10_000
  assert.equal(await memory.groupMb(10), 4000)
  now -= 1_000_000
  bytes /= 20
  assert.equal(await memory.groupMb(10), 200, "a clock set back does not keep the old reading")
})

test("on macOS a reading that failed is made again at once", async () => {
  let said = ""
  const memory = memoryOn({
    platform: "darwin",
    now: () => 0,
    read: async () => "",
    run: async (program) => (program === "ps" ? PS : said),
  })
  assert.equal(await memory.groupMb(10), null)
  said = "Chrome [10]: 64-bit    Footprint: 3145728000 B (16384 bytes per page)\n"
  assert.equal(await memory.groupMb(10), 3000)
})

test("this machine measures a process of its own", async () => {
  const { systemMemory } = await import("../src/system/memory.ts")
  const mb = (await systemMemory.processMb([process.pid])).get(process.pid)
  assert.ok(mb !== undefined && mb > 5 && mb < 2000, String(mb))
})

test("the runner measures the whole group of a process it started", async () => {
  const child = spawn("sh", ["-c", `"${process.execPath}" -e "${HOLDS_300_MB}" & wait`], { detached: true })
  try {
    await once(child.stdout, "data")
    const mb = await systemRunner().memoryMb({ pgid: child.pid! } as Instance)
    assert.ok(mb !== null && mb > 300 && mb < 1500, String(mb))
  } finally {
    process.kill(-child.pid!, "SIGKILL")
  }
})
