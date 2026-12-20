// Pi extension: refuses direct launches of what leasehold lends, and tells the agent
// when its leases change (ready, reclaimed, asked to give one back).
//
// The lease tools themselves come from the MCP server through pi-mcp-adapter:
//   "leasehold": { "command": "leasehold", "args": ["mcp"] }
// That server's holder is this pi process, which is the holder this extension follows.
//
// Install: ln -s <leasehold>/adapters/pi/leasehold.ts ~/.pi/agent/extensions/
import { statSync } from "node:fs"
import { hostname } from "node:os"

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

import { tendSocket } from "../../src/tend/session.ts"
import { connect } from "../../src/standalone/client.ts"
import { defaultConfigPath, loadConfig, type Config } from "../../src/standalone/config.ts"
import { guardCommand } from "../../src/standalone/guard.ts"
import type { LeaseEvent } from "../../src/contracts/leases.ts"

export default function leasehold(pi: ExtensionAPI) {
  const holder = process.env.LEASEHOLD_HOLDER ?? `${hostname()}:pid:${process.pid}`
  let config: Config | null = null
  let configStamp = -1
  let stopped = false

  const currentConfig = (): Config | null => {
    const path = defaultConfigPath()
    let stamp = 0
    try {
      stamp = statSync(path).mtimeMs
    } catch {
      stamp = 0
    }
    if (config === null || stamp !== configStamp) {
      try {
        config = loadConfig(path)
        configStamp = stamp
      } catch {
        // A broken config guards nothing rather than blocking every command.
        return config
      }
    }
    return config
  }

  pi.on("tool_call", async (event: { toolName: string; input: Record<string, unknown> }) => {
    if (event.toolName !== "bash" || typeof event.input.command !== "string") return undefined
    const loaded = currentConfig()
    const refused = loaded === null ? null : guardCommand(loaded, event.input.command)
    return refused === null ? undefined : { block: true, reason: refused.say }
  })

  if (tendSocket(false)) return
  const client = connect()

  const follow = async (): Promise<void> => {
    let seq = 0
    try {
      seq = (await client.call<{ seq: number }>("GET", "/events?since=999999999999&timeoutMs=0")).seq
    } catch {
      // the daemon starts with the first lease
    }
    while (!stopped) {
      try {
        const got = await client.call<{ seq: number; events: readonly LeaseEvent[] }>(
          "GET",
          `/events?since=${seq}&holder=${encodeURIComponent(holder)}&timeoutMs=30000`,
          undefined,
          40_000,
        )
        seq = got.seq
        // "queued" and "starting" are answered by the lease call itself.
        for (const one of got.events.filter((e) => e.kind !== "queued" && e.kind !== "starting"))
          pi.sendUserMessage(`[leasehold] ${one.message}`, { deliverAs: "followUp" })
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 5_000))
      }
    }
  }

  pi.on("session_start", async () => {
    void follow()
  })
  pi.on("session_shutdown", async () => {
    stopped = true
    // Leases also end on their own when this process exits; this is just sooner.
    await client
      .call("POST", `/holders/${encodeURIComponent(holder)}/release`, { reason: "the pi session ended" })
      .catch(() => undefined)
  })
}
