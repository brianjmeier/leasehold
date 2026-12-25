import { startStack, hasManifest } from "../../drivers/supabase/index.ts"
import { availableSlots } from "../../core/policy.ts"
import type { Pool, Variant } from "../config.ts"
import { varsOf, RUNNING, type Instance, type Runner, type Started, type State } from "./model.ts"

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g

export function placement(state: State, runner: Runner) {
  function freeSlots(pool: Pool, besides: Instance | null = null): number[] {
    const taken = new Set(
      Object.values(state.instances)
        .filter((one) => one !== besides && one.pool === pool.name && RUNNING.includes(one.state))
        .map((one) => one.slot),
    )
    return availableSlots(pool.slots, taken)
  }

  function portOf(pool: Pool, slot: number): number {
    return pool.basePort === 0 ? 0 : pool.basePort + slot * pool.portStride
  }

  // Finds a port nothing else answers on: a slot whose port is taken by something
  // leasehold did not start is skipped, as Tend's port-busy answer did.
  async function placed(pool: Pool, instance: Instance): Promise<string | null> {
    if (pool.basePort === 0) {
      instance.port = await runner.freePort()
      return null
    }
    const tried: number[] = []
    for (const slot of [instance.slot, ...freeSlots(pool, instance).filter((one) => one !== instance.slot)]) {
      const port = portOf(pool, slot)
      if ((await runner.portFree(port)) && freeSlots(pool, instance).includes(slot)) {
        instance.slot = slot
        instance.port = port
        return null
      }
      tried.push(port)
    }
    return `every free port of the ${pool.name} pool (${tried.join(", ")}) is taken by something leasehold did not start`
  }

  async function start(pool: Pool, instance: Instance): Promise<Started> {
    const variant = pool.variants[instance.variant] as Variant
    let started: Started
    try {
      if (instance.driver === "supabase" && instance.launch && instance.leaseId) {
        const tried = new Set([instance.slot])
        const stack = instance as Instance & { leaseId: string; launch: NonNullable<Instance["launch"]> }
        const another = () => {
          const slot = freeSlots(pool, instance).find((one) => !tried.has(one))
          if (slot === undefined) return false
          tried.add(slot)
          instance.slot = slot
          instance.port = portOf(pool, slot)
          return true
        }
        const resume = await hasManifest(stack)
        const place = { ports: runner, another }
        const result = await startStack(stack, place, () => instance.state === "starting").catch((error: Error) => ({
          kind: "failed" as const,
          why: error.message,
          preserve: resume,
        }))
        if ("kind" in result) return result
        const { outputs, checkout } = result
        instance.checkout = checkout
        instance.port = Number(new URL(outputs.DATABASE_URL!).port)
        return { kind: "started", boot: runner.bootId(), pgid: null, outputs }
      }
      const busy = await placed(pool, instance)
      if (busy !== null) return { kind: "failed", why: busy }
      const vars: Record<string, string> = varsOf(instance, null)
      const asked = new Set(
        [...variant.start, ...Object.values(variant.env)].flatMap((arg) =>
          [...arg.matchAll(PLACEHOLDER)].map((m) => m[1] as string),
        ),
      )
      for (const name of asked) {
        if (name in vars) continue
        const found =
          name === "chrome" && instance.launch?.executable ? instance.launch.executable : await runner.resolve(name)
        if (found !== null) vars[name] = found
      }
      const missing = [...asked].filter((name) => !(name in vars))
      started =
        missing.length > 0
          ? {
              kind: "failed",
              why: `nothing on this machine fills {${missing.join("}, {")}} in ${pool.name}.${instance.variant}${missing.includes("chrome") ? ": no Chrome or Chromium was found; set LEASEHOLD_CHROME to its path" : ""}`,
            }
          : await runner.start(instance, variant, vars)
    } catch (error) {
      started = { kind: "failed", why: (error as Error).message }
    }
    return started
  }

  return { freeSlots, portOf, start }
}
