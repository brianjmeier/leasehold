import { randomBytes, createHash } from "node:crypto"
import { join, dirname } from "node:path"
import { lstat, mkdir, readFile, writeFile, rename } from "node:fs/promises"
import type { Launch } from "../../contracts/leases.ts"
import { clearEnv, writeEnv } from "../../system/env.ts"
import {
  apiKeys,
  belongsTo,
  connectOf,
  excludedFor,
  isInBlock,
  serves,
  signedFor,
  LOGIN_CHECK,
  silentFor,
  workQuestion,
} from "./project.ts"
import { isRecord, loginAs, NEEDS, type Connect, type Needs } from "./connect.ts"
import { builtConfig, configure, inspect, inside } from "./files.ts"
import { envFilesOf, linesFor, NO_RECIPE, readRecipe, recipeOf, rolesOf, type EnvLine } from "./checkout.ts"
import { describePort, takeBlock, type Place } from "./blocks.ts"
import { existsProject, containers, docker, run, lines, label, removeProject, PortBusy } from "./commands.ts"

type Stack = { leaseId: string; workdir: string; variant: string; launch: Launch; slot: number }
type Saved = {
  project: string
  login: string
  apiSeed: string
  seeded: boolean
  digest: string
  createdEnv?: boolean
  createdEnvs?: Record<string, boolean>
}
const secret = () => randomBytes(24).toString("hex")
const workspaceOf = (s: Stack) => join(s.workdir, "project")
const identity = (s: Stack) =>
  "lh-" + createHash("sha256").update(dirname(s.workdir)).digest("hex").slice(0, 16) + "-" + s.leaseId
const fileOf = (s: Stack) => join(s.workdir, "stack.json")
async function save(stack: Stack, record: Saved) {
  const file = fileOf(stack)
  await writeFile(file + ".tmp", JSON.stringify(record), { mode: 0o600 })
  await rename(file + ".tmp", file)
}
export const hasManifest = (stack: Stack) =>
  lstat(fileOf(stack)).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false
      throw error
    },
  )
async function saved(stack: Stack): Promise<Saved | null> {
  const text = await readFile(fileOf(stack), "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e
    return null
  })
  if (!text) return null
  const data = JSON.parse(text) as Saved
  if (data.project !== identity(stack) || !/^[a-f0-9]{48}$/.test(data.login))
    throw new Error("Unverified Supabase lease metadata")
  return data
}
const cli = (s: Stack, args: string[]) =>
  run(s.launch.executable || "supabase", [...args, "--workdir", workspaceOf(s)], {
    timeout: args[0] === "start" ? 900000 : 180000,
  })
export function needs(variant: string): Needs {
  if (!(NEEDS as readonly string[]).includes(variant)) throw new Error("Unsupported Supabase variant")
  return variant as Needs
}

// Whether this lease made the file, or undefined before it looked. createdEnv is how a lease kept it for its only file.
const createdBy = (record: Saved, path: string): boolean | undefined => record.createdEnvs?.[path] ?? record.createdEnv

async function verifyLogin(project: string, login: string, role = "postgres") {
  const name = await run("docker", ["exec", "-i", "supabase_db_" + project, "sh", "-c", LOGIN_CHECK, "sh", role], {
    input: login + "\n",
    timeout: 10000,
  })
  if (name !== role) throw new Error("Supabase login verification failed for " + role)
}

// SQL travels on stdin only, since it carries passwords.
const asAdmin = (project: string, sql: string, timeout?: number) =>
  run(
    "docker",
    [
      "exec",
      "-i",
      "supabase_db_" + project,
      "psql",
      ..."-X -w -q -At -v ON_ERROR_STOP=1 -U supabase_admin -d postgres".split(" "),
    ],
    { input: sql, timeout },
  )

// Gives each role a login of this lease alone, and says which one could not have it.
async function giveLogins(project: string, dbUrl: string, roles: readonly string[]): Promise<string | null> {
  if (roles.length === 0) return null
  const named = roles.map((role) => `'${role}'`).join(", ")
  const there = lines(await asAdmin(project, `select rolname from pg_roles where rolname in (${named});\n`))
  const passwords = there.map((role) => [role, new URL(loginAs(dbUrl, role)).password] as const)
  if (there.length)
    await asAdmin(
      project,
      passwords.map(([role, password]) => `ALTER ROLE "${role}" LOGIN PASSWORD '${password}';\n`).join(""),
    )
  const missing = roles.filter((role) => !there.includes(role))
  if (missing.length)
    return `The database has no role ${missing.join(" or ")}, which the checkout asks a login for. Create it in a migration or in the seed.`
  for (const [role, password] of passwords) {
    const refused = await verifyLogin(project, password, role).then(
      () => false,
      () => true,
    )
    if (refused) return `The role ${role} cannot log in to the database. Check what its migration or the seed allows it.`
  }
  return null
}

const valuesOf = (env: readonly EnvLine[], details: Connect): Record<string, string> =>
  Object.fromEntries(linesFor(env, details).map((line) => [line.name, line.value]))

const isNew = (file: string): Promise<boolean> =>
  lstat(file).then(
    () => false,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return true
    },
  )
async function checked(stack: Stack, record: Saved): Promise<Connect> {
  const status: unknown = JSON.parse(await cli(stack, ["status", "-o", "json"]))
  const details = connectOf(status, needs(stack.variant))
  if (typeof details === "string") throw new Error(details)
  const rows = lines(await docker("ps", "--filter", label(record.project), "--format", "{{.Names}}|{{.Ports}}"))
  if (
    !belongsTo(details, stack.slot) ||
    !serves(rows, "supabase_db_" + record.project, details.dbUrl, 5432) ||
    (details.needs !== "db" && !serves(rows, "supabase_kong_" + record.project, details.apiUrl, 8000))
  )
    throw new Error("Supabase did not publish the expected local ports")
  if (details.needs !== "db") {
    const keys = apiKeys(record.apiSeed)
    if (
      !isRecord(status) ||
      status.PUBLISHABLE_KEY !== keys.publishable_key ||
      status.SECRET_KEY !== keys.secret_key ||
      [status.ANON_KEY, status.SERVICE_ROLE_KEY].some((v) => typeof v === "string" && !signedFor(v, keys.jwt_secret))
    )
      throw new Error("Supabase did not confirm this lease's API keys")
  }
  const url = new URL(details.dbUrl)
  url.username = "postgres"
  url.password = record.login
  return { ...details, dbUrl: url.href }
}

// Stops the project's containers, and fails while Docker still lists one. Its volumes stay.
async function closeStack(stack: Stack, project: string) {
  if ((await containers(project)).length === 0) return
  await cli(stack, ["stop"])
  if ((await containers(project)).length > 0) throw new Error("The previous stack has not finished closing")
}

// Keeps a container to what one of its kind may take, from the end of its build on.
export async function limit({ cores, memoryMb }: Pick<Launch, "cores" | "memoryMb">, container: string) {
  const words: string[] = []
  // Docker refuses more processors than it has.
  if (cores !== undefined)
    words.push("--cpus", String(Math.min(cores, Number(await docker("info", "--format", "{{.NCPU}}")))))
  // Without the second it would allow as much again on disk.
  if (memoryMb !== undefined) words.push("--memory", memoryMb + "m", "--memory-swap", memoryMb + "m")
  if (words.length) await docker("update", ...words, container)
}

const STARTS_AT_MOST = 3

// Runs the build on a free block. A port that is taken while it runs moves it to the next one.
// It keeps the volume of a stack that comes back, whose config has the lease's API keys already.
async function build(
  stack: Stack,
  config: string,
  record: Saved,
  { keep, keys }: { readonly keep: boolean; readonly keys: boolean },
  place: Place,
) {
  const exclusions = excludedFor(needs(stack.variant))
  for (let starts = 1; ; starts++) {
    const letGo = await takeBlock(stack, config, place)
    try {
      const apiSeed = keys && stack.variant !== "db" ? record.apiSeed : null
      await configure(workspaceOf(stack), config, record.project, stack.slot, apiSeed)
      await cli(stack, ["start", "-x", exclusions.join(",")])
      return
    } catch (error) {
      if (!(error instanceof PortBusy)) throw error
      const why = error.port === null ? error.message : await describePort(error.port, place.ports)
      await (keep ? closeStack(stack, record.project) : removeProject(record.project))
      // One outside the block is a port the CLI chose by itself, and the same in every block.
      const follows = error.port !== null && !isInBlock(error.port, stack.slot)
      if (follows || starts >= STARTS_AT_MOST || !place.another()) {
        const tries = follows || starts === 1 ? "" : `, after ${starts} builds that each lost a port`
        throw new Error("Supabase could not start: " + why + tries)
      }
    } finally {
      await letGo()
    }
  }
}

export async function startStack(stack: Stack, place: Place, wanted: () => boolean = () => true) {
  const workdir = workspaceOf(stack)
  await mkdir(stack.workdir, { recursive: true, mode: 0o700 })
  const prior = await saved(stack)
  const project = identity(stack)
  if (!prior && (await existsProject(project)))
    throw new Error("An existing Docker project has this lease identifier. No resources were changed.")
  const record: Saved = prior ?? {
    project,
    login: secret(),
    apiSeed: secret(),
    seeded: false,
    digest: stack.launch.digest!,
  }
  // A lease that comes back is the database it was, whatever has become of its project since.
  const built = prior ? await builtConfig(workdir) : null
  const inspected = built === null ? await inspect(stack.launch, needs(stack.variant), workdir) : null
  if (inspected && record.digest !== inspected.digest)
    throw new Error("Workspace changed while waiting. Request the database again.")
  const config = inspected?.config ?? built!
  const recipe = inspected?.recipe ?? recipeOf(stack.launch.checkout, needs(stack.variant))
  await save(stack, record)
  // Containers left from an earlier start hold the ports of the block they were built for.
  if (prior) await closeStack(stack, project)
  await build(stack, config, record, { keep: prior !== null, keys: built === null }, place)
  const ids = await containers(project)
  if (ids.length) await docker("update", "--restart=no", ...ids)
  await limit(stack.launch, "supabase_db_" + project)
  const details = await checked(stack, record)
  // Confirm the password on the container network,
  // where Supabase does not implicitly trust loopback connections.
  await asAdmin(project, "ALTER ROLE \"postgres\" LOGIN PASSWORD '" + record.login + "';\n")
  await verifyLogin(project, record.login)
  const outputs: Record<string, string> = { DATABASE_URL: details.dbUrl }
  if (details.needs !== "db")
    Object.assign(outputs, {
      SUPABASE_URL: details.apiUrl,
      SUPABASE_ANON_KEY: details.anonKey,
      SUPABASE_SERVICE_ROLE_KEY: details.serviceRoleKey,
    })
  if (!wanted()) throw new Error("The lease ended during Supabase startup")
  if (built === null && (await inspect(stack.launch, needs(stack.variant))).digest !== record.digest)
    throw new Error("Workspace changed during Supabase startup. Request another lease.")
  const roles = rolesOf(recipe)
  const seeds = recipe.seed.length > 0 && !record.seeded
  const refused = await giveLogins(project, details.dbUrl, roles)
  // Its holder may have dropped a role since. The data must still come back.
  if (refused !== null && !seeds && !prior) throw new Error(refused)
  const written: string[] = []
  for (const { path, env } of envFilesOf(recipe)) {
    const file = await inside(stack.launch.workspace, path)
    if (createdBy(record, path) === undefined) {
      record.createdEnvs = { ...record.createdEnvs, [path]: await isNew(file) }
      await save(stack, record)
    }
    const error = await writeEnv(file, stack.leaseId, valuesOf(env, details))
    if (error) throw new Error(error)
    written.push(file)
  }
  if (seeds) {
    if (!wanted()) throw new Error("The lease ended before seeding")
    await run(recipe.seed[0]!, recipe.seed.slice(1), {
      cwd: stack.launch.workspace,
      seedEnv: valuesOf(recipe.env, details),
      timeout: 600000,
    })
    // A seed can create a role, or give one a fixed password again.
    const refused = await giveLogins(project, details.dbUrl, roles)
    if (refused !== null) throw new Error(refused)
    record.seeded = true
    await save(stack, record)
  }
  const envFile = recipe.envFile ? written.shift()! : null
  return { outputs, checkout: { envFile, otherEnvFiles: written, seeded: recipe.seed.length ? recipe.seed : null } }
}

export async function checkStack(stack: Stack) {
  const record = await saved(stack)
  if (!record) throw new Error("No verified Supabase project for this lease")
  const details = await checked(stack, record)
  await verifyLogin(record.project, record.login)
  return details
}

// For how long the client at work in the database has been silent, or null when there is none.
export const clientSilentFor = async (stack: Stack) =>
  silentFor(await asAdmin(identity(stack), workQuestion(), 10_000))

// What the data of a running database takes on disk. Read inside, since Docker adds up every volume it has.
export async function diskMb(stack: Stack): Promise<number> {
  const du = ["du", "-sk", "/var/lib/postgresql/data"]
  const said = await run("docker", ["exec", "-i", "supabase_db_" + identity(stack), ...du], { timeout: 5_000 })
  const kb = Number(/^\d+/.exec(said)?.[0] ?? NaN)
  if (!Number.isFinite(kb)) throw new Error("Cannot read the size of the database")
  return Math.round(kb / 1024)
}

export async function stopStack(stack: Stack, keep: boolean) {
  const record = await saved(stack)
  if (!record) return
  for (const { path } of envFilesOf(readRecipe(stack.launch.checkout ?? NO_RECIPE))) {
    try {
      await clearEnv(await inside(stack.launch.workspace, path), stack.leaseId, createdBy(record, path))
    } catch {
      process.stderr.write("leasehold: unable to clear a changed checkout path\n")
    }
  }
  if (keep) await closeStack(stack, record.project)
  else await removeProject(record.project)
}

export async function isMissing(stack: Stack) {
  try {
    const project = identity(stack)
    const active = await docker("ps", "--format", "{{.Names}}", "--filter", label(project))
    if (lines(active).includes("supabase_db_" + project)) return false
    return !lines(await docker("ps", "--format", "{{.Names}}")).includes("supabase_db_" + project)
  } catch {
    return false
  }
}
