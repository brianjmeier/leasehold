// Pi extension: refuses direct launches of what leasehold lends, tells the agent when its
// leases change (ready, reclaimed, asked to give one back), and tells leasehold that the
// agent is at work, so that it is not asked in the middle of it.
//
// Pi connects to the MCP server separately through its mcp.json entry.
//   "leasehold": { "command": "leasehold", "args": ["mcp"] }
// That server's holder is this pi process, which is the holder this extension follows.
//
// Install: ln -s <leasehold>/adapters/pi/leasehold.ts ~/.pi/agent/extensions/
import { statSync } from "node:fs"
import { hostname } from "node:os"

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

import { tendSocket } from "../../src/tend/session.ts"
import { connect, sayAtWork } from "../../src/standalone/client.ts"
import { defaultConfigPath, defaultHome, loadConfig, type Config } from "../../src/standalone/config.ts"
import { guardCommand } from "../../src/standalone/guard.ts"
import { hearAtWork } from "../../src/tend/service.ts"
import type { EventKind, LeaseEvent } from "../../src/contracts/leases.ts"

// What an agent waits for, or loses while it works.
const WAKES: readonly EventKind[] = ["ready", "failed", "killed"]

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

  const standalone = !tendSocket(false)

  pi.on("tool_call", async (event: { toolName: string; input: Record<string, unknown> }) => {
    // Not awaited: no tool waits for it. Under Tend it reaches the bridge of this session, if any.
    if (standalone) void sayAtWork(holder)
    else hearAtWork(defaultHome(), holder)
    if (event.toolName !== "bash" || typeof event.input.command !== "string") return undefined
    const loaded = currentConfig()
    const refused = loaded === null ? null : guardCommand(loaded, event.input.command)
    return refused === null ? undefined : { block: true, reason: refused.say }
  })

  if (!standalone) return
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
        for (const one of got.events.filter((e) => e.kind !== "queued" && e.kind !== "starting")) {
          const text = `[leasehold] ${one.message}`
          // A session that rests is shown the question, and is not woken to answer it by its next tool.
          if (WAKES.includes(one.kind)) pi.sendUserMessage(text, { deliverAs: "followUp" })
          else pi.sendMessage({ customType: "leasehold", content: text, display: true }, { triggerTurn: false })
        }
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
