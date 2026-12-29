import { realpath } from "node:fs/promises"
import type { Launch, LeaseAsk } from "../contracts/leases.ts"
import { inspect } from "./supabase/files.ts"
import { needs } from "./supabase/index.ts"

type Options = {
  driver?: "chrome" | "supabase" | "server" | "host"
  checkout?: unknown
  command?: string
  readyPath?: string
  executable?: string
  defaultVariant: string
}

// Agent arguments never supply binaries, seed commands or the workspace.
// These are inherited from local config or the trusted stdio supervisor.
export async function prepare(ask: LeaseAsk, pool: Options): Promise<LeaseAsk> {
  const launch: Launch = {
    workspace: ask.launch?.workspace ?? process.cwd(),
    command: pool.command,
    checkout: pool.checkout,
    readyPath: pool.readyPath,
    executable: pool.executable,
    ...ask.launch,
  }
  if (pool.driver === "supabase") {
    const workspace = await realpath(launch.workspace)
    // One who holds a database already gets it back, also while the project cannot be read.
    const read = await inspect({ ...launch, workspace }, needs(ask.variant ?? pool.defaultVariant)).then(
      ({ digest }) => ({ digest }),
      (error: Error) => ({ problem: error.message }),
    )
    return { ...ask, launch: { ...launch, workspace, ...read } }
  }
  if (pool.driver === "server" && !launch.command?.trim())
    throw new Error("Configure the development server command first")
  return { ...ask, launch }
}

// What the project of a launch is now, or null while it cannot be read.
export const digestOf = (launch: Launch, variant: string): Promise<string | null> =>
  inspect(launch, needs(variant)).then(
    ({ digest }) => digest,
    () => null,
  )

export async function chromeSocket(port: number) {
  const response = await fetch("http://127.0.0.1:" + port + "/json/version", {
    signal: AbortSignal.timeout(3000),
    redirect: "error",
  })
  const data = (await response.json()) as { webSocketDebuggerUrl?: string }
  const address = new URL(data.webSocketDebuggerUrl ?? "")
  if (
    address.protocol !== "ws:" ||
    address.port !== String(port) ||
    !["127.0.0.1", "localhost"].includes(address.hostname)
  )
    throw new Error("Chrome did not report its local debugger socket")
  return address.href
}
