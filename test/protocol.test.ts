import assert from "node:assert/strict"
import { test } from "node:test"
import { operation, readLease, readSession } from "../src/contracts/tend.ts"

test("only known operations and declared variants cross the Tend boundary", () => {
  const variants = ["headless", "headed"]
  assert.deepEqual(operation({ action: "lease", owner: "foreign" }, variants), { kind: "lease", needs: "headless" })
  assert.equal(operation({ action: "lease", needs: "other" }, variants), null)
  assert.equal(operation({ action: "keep", kept: 1 }, variants), null)
  assert.equal(operation({ action: "releaseFor" }, variants), null)
  assert.equal(operation({ action: "lease" }, []), null)
})

test("an incompatible Tend response fails before creating a lease reference", () => {
  const pools = [{ name: "chrome", variants: ["headless"] }]
  assert.throws(() => readSession({ attached: false, pools }), /session/)
  assert.throws(() => readSession({ attached: true, pools: [{ name: "chrome", variants: [] }] }), /session/)
  assert.throws(() => readLease({ lease: { kind: "ready" } }), /valid lease/)
  assert.throws(() => readLease({ lease: { kind: "building", waits: { ahead: "0" } } }), /valid lease/)
  assert.throws(() => readLease({ lease: { kind: "changed" } }), /valid lease/)
})
