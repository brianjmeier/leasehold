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
  isRecord,
  NEEDS,
  serves,
  signedFor,
  activityOf,
  activityProbeOf,
  type Connect,
  type Needs,
} from "./project.ts"
import { configure, inspect, inside } from "./files.ts"
import { linesFor } from "./checkout.ts"
import { existsProject, containers, docker, run, lines, label, removeProject, PortBusy } from "./commands.ts"

type Stack = { leaseId: string; workdir: string; variant: string; launch: Launch; slot: number }
type Saved = { project: string; login: string; apiSeed: string; seeded: boolean; digest: string; createdEnv?: boolean }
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

async function verifyLogin(project: string, login: string) {
  const check =
    'IFS= read -r PGPASSWORD && export PGPASSWORD PGREQUIREAUTH=scram-sha-256 && exec psql -X -w -h "$(hostname)" -U postgres -d postgres -Atqc "select session_user,current_user"'
  const names = await run("docker", ["exec", "-i", "supabase_db_" + project, "sh", "-c", check], {
    input: login + "\n",
    timeout: 10000,
  })
  if (names !== "postgres|postgres") throw new Error("Supabase login verification failed")
}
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

export async function startStack(stack: Stack, another: () => Promise<boolean>, wanted: () => boolean = () => true) {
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
  const { config, recipe, digest } = await inspect(stack.launch, needs(stack.variant), workdir)
  if (record.digest !== digest) throw new Error("Workspace changed while waiting. Request the database again.")
  await save(stack, record)
  const exclusions = excludedFor(needs(stack.variant))
  for (let i = 0; ; i++) {
    await configure(workdir, config, project, stack.slot, stack.variant === "db" ? null : record.apiSeed)
    try {
      await cli(stack, ["start", "-x", exclusions.join(",")])
      break
    } catch (error) {
      if (!(error instanceof PortBusy) || i >= 2 || prior) throw error
      await removeProject(project)
      if (!(await another())) throw error
    }
  }
  const ids = await containers(project)
  if (ids.length) await docker("update", "--restart=no", ...ids)
  const details = await checked(stack, record)
  // The password travels on stdin only. Confirm it on the container network,
  // where Supabase does not implicitly trust loopback connections.
  await run(
    "docker",
    [
      "exec",
      "-i",
      "supabase_db_" + project,
      "psql",
      "-X",
      "-w",
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "supabase_admin",
      "-d",
      "postgres",
    ],
    { input: "ALTER ROLE postgres PASSWORD '" + record.login + "';\n" },
  )
  await verifyLogin(project, record.login)
  const outputs: Record<string, string> = { DATABASE_URL: details.dbUrl }
  if (details.needs !== "db")
    Object.assign(outputs, {
      SUPABASE_URL: details.apiUrl,
      SUPABASE_ANON_KEY: details.anonKey,
      SUPABASE_SERVICE_ROLE_KEY: details.serviceRoleKey,
    })
  if (!wanted()) throw new Error("The lease ended during Supabase startup")
  if ((await inspect(stack.launch, needs(stack.variant))).digest !== record.digest)
    throw new Error("Workspace changed during Supabase startup. Request another lease.")
  const env = Object.fromEntries(linesFor(recipe.env, details).map((line) => [line.name, line.value]))
  const envFile = recipe.envFile ? await inside(stack.launch.workspace, recipe.envFile) : null
  if (envFile) {
    if (record.createdEnv === undefined) {
      record.createdEnv = await lstat(envFile).then(
        () => false,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error
          return true
        },
      )
      await save(stack, record)
    }
    const error = await writeEnv(envFile, stack.leaseId, env)
    if (error) throw new Error(error)
  }
  if (recipe.seed.length && !record.seeded) {
    if (!wanted()) throw new Error("The lease ended before seeding")
    await run(recipe.seed[0]!, recipe.seed.slice(1), { cwd: stack.launch.workspace, seedEnv: env, timeout: 600000 })
    record.seeded = true
    await save(stack, record)
  }
  return { outputs, checkout: { envFile, seeded: recipe.seed.length ? recipe.seed : null } }
}

export async function checkStack(stack: Stack) {
  const record = await saved(stack)
  if (!record) throw new Error("No verified Supabase project for this lease")
  const details = await checked(stack, record)
  await verifyLogin(record.project, record.login)
  return details
}

export async function activity(stack: Stack, dbUrl: string) {
  const probe = activityProbeOf({ needs: "db", dbUrl })
  if (typeof probe === "string") return null
  const status = activityOf(
    await docker(
      "exec",
      "supabase_db_" + identity(stack),
      "psql",
      "-X",
      "-U",
      "postgres",
      "-d",
      "template1",
      "-tA",
      "-c",
      probe.sql,
    ),
  )
  if (typeof status === "string") return null
  return status.connections > 0 ? "1" : "transactions=" + status.transactions
}

export async function stopStack(stack: Stack, keep: boolean) {
  const record = await saved(stack)
  if (!record) return
  const path = (stack.launch.checkout as { envFile?: string } | undefined)?.envFile
  if (path) {
    try {
      await clearEnv(await inside(stack.launch.workspace, path), stack.leaseId, record.createdEnv)
    } catch {
      process.stderr.write("leasehold: unable to clear a changed checkout path\n")
    }
  }
  if (keep) await cli(stack, ["stop"])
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
