import type { Ports } from "../../system/ports.ts"
import { docker, lines } from "./commands.ts"
import { claimPort, containerOn, portsOf } from "./project.ts"

export type Place = {
  readonly ports: Ports
  // Moves the stack to a slot no lease here has or has tried, or says there is none.
  readonly another: () => boolean
}

const NAMED_AT_MOST = 3

const published = async () => lines(await docker("ps", "--format", "{{.Names}}|{{.Ports}}"))

export async function describePort(port: number, ports: Ports): Promise<string> {
  const container = containerOn(await published().catch(() => []), port)
  const holder = container === null ? await ports.portHolder(port) : "the container " + container
  return `port ${port} is ${holder === null ? "taken by another program" : "held by " + holder}`
}

async function takenIn(needed: readonly number[], ports: Ports): Promise<number | null> {
  for (const port of needed) if (!(await ports.portFree(port))) return port
  // A Docker on another host, or one that forwards without listening, only shows here.
  const rows = await published()
  return needed.find((port) => containerOn(rows, port) !== null) ?? null
}

// Puts the stack on a block whose ports are all free, and keeps every other build on this
// machine off that block until the answer is called.
export async function takeBlock(stack: { readonly slot: number }, config: string, { ports, another }: Place) {
  const taken: number[] = []
  do {
    const letGo = await ports.holdPort(claimPort(stack.slot))
    if (letGo === null) continue
    let port: number | null
    try {
      port = await takenIn(portsOf(config, stack.slot), ports)
    } catch (error) {
      await letGo()
      throw error
    }
    if (port === null) return letGo
    await letGo()
    taken.push(port)
  } while (another())
  if (taken.length === 0) throw new Error("Other databases are being built in every block of Supabase ports")
  const named = await Promise.all(taken.slice(0, NAMED_AT_MOST).map((port) => describePort(port, ports)))
  const rest = taken.length > named.length ? `, and ${taken.length - named.length} more blocks are taken` : ""
  throw new Error(`No block of Supabase ports is free: ${named.join(", ")}${rest}`)
}
