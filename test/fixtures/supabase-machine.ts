// A machine whose docker and supabase are the stand-in, with checkouts to lease databases for.
import type { TestContext } from "node:test"
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { inspect } from "../../src/drivers/supabase/files.ts"
import { startStack } from "../../src/drivers/supabase/index.ts"
import type { Ports } from "../../src/system/ports.ts"

const PATH = process.env.PATH
export const STATIC = "static"

export function machine(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lh-stack-")))
  const programs = join(root, "bin")
  mkdirSync(programs)
  for (const name of ["docker", "supabase"])
    copyFileSync(new URL("./supabase-stand-in.mjs", import.meta.url), join(programs, name))
  writeFileSync(join(programs, "package.json"), '{"type":"module"}')
  writeFileSync(join(programs, "servers.json"), "{}")
  process.env.PATH = programs + delimiter + PATH
  t.after(() => {
    process.env.PATH = PATH
    rmSync(root, { recursive: true, force: true })
  })

  const checkoutOf = (name: string) => {
    const workspace = join(root, name)
    mkdirSync(join(workspace, "supabase/migrations"), { recursive: true })
    writeFileSync(join(workspace, "supabase/config.toml"), 'project_id = "app"\n[api]\nport=54321\n[db]\nport=54322\n')
    writeFileSync(
      join(workspace, "supabase/migrations/1_roles.sql"),
      `create role app_user login password '${STATIC}';\ncreate role app_admin;\n`,
    )
    return workspace
  }
  const stackOf = async (leaseId: string, workspace: string, checkout: unknown, variant: "db" | "auth" = "db") => ({
    leaseId,
    workdir: join(root, "leases", leaseId),
    variant,
    slot: 0,
    launch: { workspace, checkout, digest: (await inspect({ workspace, checkout }, variant)).digest },
  })
  const start = (stack: Parameters<typeof startStack>[0]) =>
    startStack(stack, { ports: portsOf(), another: () => false })
  // Whether the server listening on the URL's port now lets its login in.
  const reaches = (url: string) => {
    const { port, username, password } = new URL(url)
    const servers = Object.values(
      JSON.parse(readFileSync(join(programs, "servers.json"), "utf8")) as Record<
        string,
        { port: string; running: boolean; roles: Record<string, string> }
      >,
    )
    const listening = servers.find((one) => one.running && one.port === port)
    return listening !== undefined && listening.roles[username] === password
  }
  const dropRole = (role: string) => {
    const file = join(programs, "servers.json")
    const servers = JSON.parse(readFileSync(file, "utf8")) as Record<string, { roles: Record<string, string> }>
    for (const server of Object.values(servers)) delete server.roles[role]
    writeFileSync(file, JSON.stringify(servers))
  }
  const linesOf = (name: string) =>
    existsSync(join(programs, name)) ? readFileSync(join(programs, name), "utf8").split("\n").filter(Boolean) : []
  return {
    root,
    checkoutOf,
    stackOf,
    start,
    reaches,
    dropRole,
    // A program that takes the port once a build is under way, so no check sees it.
    grab: (port: number) => appendFileSync(join(programs, "grabbed"), port + "\n"),
    // A service publishes this port whatever block the project is in, and it is taken.
    alwaysAsksFor: (port: number) => writeFileSync(join(programs, "default-port"), port + "\n"),
    // The db port of each `supabase start` so far.
    starts: () => linesOf("starts").map(Number),
    // Every project with containers, and the db port they hold.
    running: () =>
      Object.entries(
        JSON.parse(readFileSync(join(programs, "servers.json"), "utf8")) as Record<
          string,
          { port: string; running: boolean }
        >,
      )
        .filter(([, one]) => one.running)
        .map(([project, one]) => [project, Number(one.port)] as const),
    // Every project that has containers or a volume.
    projects: () => Object.keys(JSON.parse(readFileSync(join(programs, "servers.json"), "utf8")) as object),
    // Runs containers of a project this engine knows nothing of.
    foreign: (project: string, port: number) => {
      const file = join(programs, "servers.json")
      const servers = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
      writeFileSync(file, JSON.stringify({ ...servers, [project]: { port: String(port), running: true, roles: {} } }))
    },
    // The database container dies, and the project's others stay up.
    loseDatabase: (project: string) => {
      const file = join(programs, "servers.json")
      const servers = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>
      servers[project]!.lost = true
      writeFileSync(file, JSON.stringify(servers))
    },
    // What Postgres answers from now on when it is asked who is at work: a client that said
    // something this long ago, nobody, or no answer at all.
    clientSilentFor: (ms: number | null | "fails") => writeFileSync(join(programs, "work"), String(ms ?? "")),
    // What each container was kept to so far.
    limits: () => linesOf("limits"),
    // How often it was asked.
    looks: () => linesOf("looks").length,
    // Reading what a database takes on disk goes wrong from now on.
    sizeReading: (how: "fails" | "hangs") => writeFileSync(join(programs, "size"), how + "\n"),
    // The commands of the Supabase CLI that fail from now on.
    failing: (...commands: string[]) => writeFileSync(join(programs, "failing"), commands.join("\n")),
  }
}

// Ports as this machine would answer: taken ones by the program that listens there.
export const portsOf = (taken: ReadonlyMap<number, string> = new Map(), held = new Set<number>()): Ports => ({
  portFree: async (port) => !taken.has(port),
  holdPort: async (port) => {
    if (held.has(port)) return null
    held.add(port)
    return async () => void held.delete(port)
  },
  portHolder: async (port) => taken.get(port) ?? null,
})
