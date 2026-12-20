import type { LeaseService } from "../contracts/leases.ts"
import type { Client } from "./client.ts"

// The standalone API is the only MCP adapter that speaks /leases over HTTP.
export function standaloneService(client: Client): LeaseService {
  const path = (id: string) => "/leases/" + encodeURIComponent(id)
  return {
    pools: () => client.call("GET", "/pools"),
    ask: (input) =>
      client.call("POST", "/leases", { ...input, workspace: process.env.LEASEHOLD_WORKSPACE || process.cwd() }),
    list: (holder) =>
      client.call("GET", holder === undefined ? "/leases" : "/leases?holder=" + encodeURIComponent(holder)),
    get: (id) => client.call("GET", path(id)),
    wait: (id, ms) => client.call("GET", path(id) + "/wait?timeoutMs=" + ms, undefined, ms + 10_000),
    using: (id) => client.call("POST", path(id) + "/using"),
    keep: (id, keep) => client.call("POST", path(id) + "/keep", { keep }),
    release: (id, reason) => client.call("POST", path(id) + "/release", { reason }),
    events: (since, holder, timeoutMs) =>
      client.call(
        "GET",
        "/events?" + new URLSearchParams({ since: String(since), holder, timeoutMs: String(timeoutMs) }),
        undefined,
        timeoutMs + 10_000,
      ),
    supervisor: {
      sweep: () => client.call("POST", "/sweep"),
      strays: (pool) => client.call("GET", pool === undefined ? "/strays" : "/strays?pool=" + encodeURIComponent(pool)),
    },
  }
}
