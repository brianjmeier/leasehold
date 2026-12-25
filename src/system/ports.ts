import { execFile } from "node:child_process"
import { createServer } from "node:net"

export type Ports = {
  // Whether a program could listen on the port at every local address.
  portFree(port: number): Promise<boolean>
  // Listens on the port until the answer is called, or null when something else holds it.
  // The system lets go of it if this process dies, so nothing stale can block the port.
  holdPort(port: number): Promise<(() => Promise<void>) | null>
  // What holds the port, when this account may know.
  portHolder(port: number): Promise<string | null>
}

// macOS lets one program bind an address while another listens on a different one, so each is asked.
const ADDRESSES = ["127.0.0.1", "0.0.0.0", "::1", "::"] as const

// Machines without IPv6 have no such address, which leaves nothing to hold.
const NO_ADDRESS = ["EADDRNOTAVAIL", "EAFNOSUPPORT"]

const listen = (port: number, host: string): Promise<(() => Promise<void>) | string> =>
  new Promise((resolve) => {
    const server = createServer((socket) => socket.destroy())
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message))
    server.listen({ port, host, exclusive: true }, () => {
      server.unref()
      resolve(() => new Promise((closed) => server.close(() => closed())))
    })
  })

// lsof -F: a line per field, p<pid> and c<command> before each n<address> of theirs.
export const lsofHolder = (said: string, port: number): string | null => {
  let pid = ""
  let command = ""
  for (const line of said.split("\n")) {
    if (line.startsWith("p")) pid = line.slice(1)
    if (line.startsWith("c")) command = line.slice(1)
    if (line.startsWith("n") && line.slice(1).split("->")[0]!.endsWith(":" + port)) return `${command} (pid ${pid})`
  }
  return null
}

export const ssHolder = (said: string): string | null => {
  const found = /users:\(\("([^"]+)",pid=(\d+)/.exec(said)
  return found === null ? null : `${found[1]} (pid ${found[2]})`
}

const outputOf = (program: string, args: readonly string[]): Promise<string> =>
  new Promise((resolve) => execFile(program, args, { timeout: 5_000 }, (_, stdout) => resolve(stdout)))

export const systemPorts: Ports = {
  portFree: async (port) => {
    for (const address of ADDRESSES) {
      const held = await listen(port, address)
      if (typeof held !== "string") await held()
      else if (!NO_ADDRESS.includes(held)) return false
    }
    return true
  },
  holdPort: async (port) => {
    const held = await listen(port, "127.0.0.1")
    return typeof held === "string" ? null : held
  },
  portHolder: async (port) =>
    process.platform === "darwin"
      ? lsofHolder(await outputOf("/usr/sbin/lsof", ["-nP", "-iTCP:" + port, "-Fpcn"]), port)
      : ssHolder(await outputOf("ss", ["-Htanp", "sport = :" + port])),
}
