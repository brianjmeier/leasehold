import { createInterface } from "node:readline"
import type { LeaseService } from "../contracts/leases.ts"
import { VERSION } from "../version.ts"
import type { McpOptions } from "./options.ts"
import { leaseTools, type Tool } from "./tools.ts"

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]

export const serveMcp = async (
  client: LeaseService,
  options: McpOptions,
  io: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream } = {
    input: process.stdin,
    output: process.stdout,
  },
): Promise<void> => {
  const { tools, instructions, offered } = await leaseTools(client, options)
  return serveTools(
    tools,
    instructions,
    io,
    options.notify && client.events ? { events: client.events, holder: options.holder.id, offered } : undefined,
  )
}

export async function serveTools(
  tools: readonly Tool[],
  instructions: string,
  io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream } = {
    input: process.stdin,
    output: process.stdout,
  },
  notifications?: { events: NonNullable<LeaseService["events"]>; holder: string; offered: (pool: string) => boolean },
  toolsFor?: (meta: unknown) => Promise<readonly Tool[]>,
) {
  const send = (message: unknown): void => {
    io.output.write(`${JSON.stringify(message)}\n`)
  }
  let closed = false
  let ready = false
  let seq = 0
  const follow = async (): Promise<void> => {
    if (!notifications) return
    const { events, holder, offered } = notifications
    try {
      seq = (await events(Number.MAX_SAFE_INTEGER, holder, 0)).seq
    } catch {
      // The daemon may not be up yet. Start from zero against our own holder.
    }
    while (!closed) {
      try {
        const got = await events(seq, holder, 30_000)
        if (closed) return
        seq = got.seq
        if (ready)
          for (const event of got.events)
            if (offered(event.pool))
              send({
                jsonrpc: "2.0",
                method: "notifications/message",
                params: {
                  level:
                    event.kind === "failed" || event.kind === "killed" || event.kind === "asked" ? "warning" : "info",
                  logger: "leasehold",
                  data: event.message,
                },
              })
      } catch {
        if (!closed) await new Promise((resolve) => setTimeout(resolve, 5_000))
      }
    }
  }
  if (notifications) void follow()

  const handle = async (message: {
    id?: string | number
    method?: string
    params?: Record<string, unknown>
  }): Promise<void> => {
    const { id, method, params } = message
    if (id === undefined || method === undefined) {
      if (method === "notifications/initialized") ready = true
      return
    }
    const reply = (result: unknown): void => send({ jsonrpc: "2.0", id, result })
    try {
      if (method === "initialize") {
        const asked = typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOLS[0]
        reply({
          protocolVersion: PROTOCOLS.includes(asked as string) ? asked : PROTOCOLS[0],
          capabilities: { tools: {}, logging: {} },
          serverInfo: { name: "leasehold", version: VERSION },
          instructions,
        })
      } else if (method === "ping" || method === "logging/setLevel") reply({})
      else if (method === "tools/list") reply({ tools: tools.map(({ call: _call, ...tool }) => tool) })
      else if (method === "tools/call") {
        const allowed = toolsFor ? await toolsFor(params?._meta) : tools
        const tool = allowed.find((one) => one.name === params?.name)
        if (tool === undefined)
          return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `no tool ${String(params?.name)}` } })
        try {
          const out = await tool.call((params?.arguments as Record<string, unknown> | undefined) ?? {})
          reply({
            content: [{ type: "text", text: out.text }],
            structuredContent: { result: out.data },
            isError: out.isError === true,
          })
        } catch (error) {
          reply({ content: [{ type: "text", text: (error as Error).message }], isError: true })
        }
      } else send({ jsonrpc: "2.0", id, error: { code: -32601, message: `no method ${method}` } })
    } catch (error) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: (error as Error).message } })
    }
  }

  const lines = createInterface({ input: io.input })
  for await (const line of lines) {
    if (line.trim() === "") continue
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })
      continue
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } })
      continue
    }
    void handle(message as { id?: string | number; method?: string; params?: Record<string, unknown> })
  }
  closed = true
}
