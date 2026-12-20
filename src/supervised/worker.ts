// A single trusted MCP client owns this private stdio stream. It authenticates
// holders and supplies resource drivers. No socket, daemon discovery or fork.
import { capacity, freeBlock, hasRoom, isRunning, released, requested } from "../core/managed.ts"
import { sparedFor } from "../core/policy.ts"
import { serveTools } from "../mcp/server.ts"
import type { Tool } from "../mcp/tools.ts"
import { object, recordsOf, storage, type Row } from "./store.ts"

type Input = Record<string, unknown>
const names = {
  pool_open: "Open a named pool and import existing records only on first use.",
  held: "Read the durable pool snapshot for the supervisor.",
  lease: "Request or resume the holder's resource.",
  lease_wait: "Inspect a holder's queue position.",
  release: "Schedule removal of a holder's resource.",
  keep: "Change idle protection.",
  using: "Record activity and answer a give-back request.",
  driver_claim: "Claim a build slot and port block before starting a resource.",
  driver_publish: "Publish a driver result only if its snapshot is current.",
}
type Name = keyof typeof names
const text = (value: unknown) => {
  if (typeof value !== "string" || !value.length) throw new Error("Expected a non-empty string")
  return value
}
const count = (value: unknown) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new Error("Expected a positive integer")
  return value
}

// A driver with an unfinished login handshake can still have a running stack.
const retained = (one: Row) =>
  object(one.built) &&
  object(one.built.admission) &&
  (one.state.kind === "leaving" || (one.state.kind === "failed" && one.state.resume))
const running = (one: Row) => isRunning(one) || retained(one)

function ask(prior: Row | undefined, input: Input, now: number): Row {
  if (!object(input.fields) || Object.keys(input.fields).some((key) => !["spec", "needs", "tendy"].includes(key)))
    throw new Error("Expected driver identity fields")
  const fields = input.fields
  const same =
    prior && Object.entries(fields).every(([key, value]) => JSON.stringify(prior[key]) === JSON.stringify(value))
  const next = requested<Record<string, unknown>, unknown, unknown>(
    prior ?? null,
    fields,
    {
      wanted: text(input.wanted),
      workdir: text(input.workdir),
      at: now,
    },
    !!same,
  )
  if (
    prior?.state.kind === "failed" &&
    retained(prior) &&
    next.state.kind === "asked" &&
    object(next.built) &&
    object(next.built.admission)
  ) {
    return {
      ...next,
      built: { ...next.built, admission: { ...next.built.admission, attempts: 0 } },
      state: { ...next.state, building: true },
    }
  }
  return next
}

export function scheduler(db: ReturnType<typeof storage>) {
  return (name: Name, input: Input) => {
    const pool = text(input.pool)
    if (name === "pool_open") {
      db.open(pool, input.records ?? {})
      return { opened: true }
    }
    const { records, revision } = db.read(pool)
    if (name === "held") return { records, revision }
    if (input.revision !== undefined && input.revision !== revision) return { conflict: true }
    if (name === "driver_publish") {
      if (input.revision === undefined) throw new Error("Driver publication requires a revision")
      db.write(pool, revision, recordsOf(input.records))
      return { written: true }
    }
    const owner = text(input.owner)
    if (Object.hasOwn(Object.prototype, owner)) throw new Error("Invalid owner")
    const current = records[owner]
    const now = Date.now()
    const save = (one: Row) => {
      db.write(pool, revision, { ...records, [owner]: one })
      return { record: one }
    }
    if (name === "lease") return save(ask(current, input, now))
    if (!current) return { record: null }
    if (name === "release") return save(released(current))
    if (name === "keep" || name === "using") {
      if (name === "keep" && typeof input.kept !== "boolean") throw new Error("Expected kept")
      if (current.state.kind === "leaving") return { record: current }
      if (name === "keep" && !input.touch) return save({ ...current, kept: input.kept === true })
      const spare = current.asking !== null || (name === "using" && !input.touch)
      return save({
        ...current,
        kept: name === "keep" ? input.kept === true : current.kept,
        ...(input.touch ? { usedAt: now, touchedAt: now } : {}),
        asking: null,
        sparedUntil: spare ? now + sparedFor(current.askedTimes, count(input.idle)) : current.sparedUntil,
      })
    }
    const waits = capacity(records, owner, current, count(input.limit), now, running)
    if (name === "lease_wait")
      return {
        record: current,
        waits: current.state.kind === "asked" && !current.state.building && !hasRoom(waits) ? waits : null,
      }
    if (current.state.kind !== "asked" || (current.state.building && !input.resume)) return { record: null }
    if (!current.state.building && !hasRoom(waits)) {
      save({ ...current, state: { ...current.state, lookedAt: now } })
      return { record: null }
    }
    const slots = count(input.slots)
    if (slots > 65536) throw new Error("Too many port blocks")
    const block = current.block ?? freeBlock(records, owner, slots, [])
    if (block === null) return { record: null }
    return save({ ...current, block, state: { ...current.state, building: true, lookedAt: now } })
  }
}

export async function runWorker(home: string) {
  const db = storage(home)
  try {
    const perform = scheduler(db)
    const tools = (Object.keys(names) as Name[]).map(
      (name): Tool => ({
        name,
        description: names[name],
        inputSchema: {
          type: "object",
          properties: {
            pool: { type: "string" },
            owner: { type: "string" },
            revision: { type: "integer" },
            fields: { type: "object" },
            wanted: { type: "string" },
            workdir: { type: "string" },
            limit: { type: "integer" },
            slots: { type: "integer" },
            records: { type: "object" },
            resume: { type: "boolean" },
            kept: { type: "boolean" },
            touch: { type: "boolean" },
            idle: { type: "integer" },
          },
          required: ["pool"],
        },
        call: async (input) => ({ text: names[name], data: perform(name, input) }),
      }),
    )
    await serveTools(
      tools,
      "Private supervisor connection. Never forward driver tools or other owners' records to agents.",
    )
  } finally {
    db.close()
  }
}
