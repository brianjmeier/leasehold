// Ported from Tend’s database driver. See THIRD_PARTY.md.
import { createHash, createHmac } from "node:crypto"
import { createRequire } from "node:module"
import { isRecord, type Connect, type Needs } from "./connect.ts"
const { parse } = createRequire(import.meta.url)("../vendor/smol-toml.cjs") as {
  parse: (text: string) => Record<string, unknown>
}
const thrownWords = (e: unknown) => (e instanceof Error ? e.message : String(e))

export const PROJECT_LABEL = "com.supabase.cli.project"

export const BLOCKS = 100

const SERVICES = [
  "gotrue",
  "realtime",
  "storage-api",
  "imgproxy",
  "kong",
  "mailpit",
  "postgrest",
  "postgres-meta",
  "studio",
  "edge-runtime",
  "logflare",
  "vector",
  "supavisor",
] as const

const AUTH: readonly string[] = ["kong", "gotrue", "postgrest", "mailpit"]

const KEPT: { readonly [N in Needs]: readonly string[] } = {
  db: [],
  auth: AUTH,
  full: [...AUTH, "realtime"],
}

const PORT_LINE = /^(\s*[a-z_]*port\s*=\s*)(\d+)(.*)$/

const PROJECT_LINE = /^\s*project_id\s*=/

const MIGRATION_FILE = /^(\d+)_.*\.sql$/

const PORT_TAKEN = ["address already in use", "port is already allocated"]

const SERVER_TROUBLE: readonly RegExp[] = [/\bPANIC:/, /\bFATAL:/, /\bERROR:/]

const CLIENT_LINE = /\s[^\s@[\]]+@[^\s@[\]]+\s+[A-Z]+:/

const ERROR_LINE = /^(error|fatal)\b/i

const SAID_AT_MOST = 800

const DATABASE_SAID_AT_MOST = 600

export const excludedFor = (needs: Needs): readonly string[] =>
  SERVICES.filter((service) => !KEPT[needs].includes(service))

export const portBase = (block: number): number => 35_000 + 100 * block

// One port past the blocks for each of them: whoever listens on it is building in that block.
export const claimPort = (block: number): number => portBase(BLOCKS) + block

export const rewriteConfig = (config: string, project: string, block: number): string =>
  config
    .split("\n")
    .map((line) => {
      if (PROJECT_LINE.test(line)) return `project_id = "${project}"`
      const port = PORT_LINE.exec(line)
      return port === null ? line : `${port[1]}${portBase(block) + (Number(port[2]) % 100)}${port[3]}`
    })
    .join("\n")

const PORT_KEY = /^[a-z_]*port$/

const PLAINLY =
  'write project_id and every port each on a line of its own, like project_id = "shop" at the top and port = 54322 under its section'

export const portsIn = (value: unknown, at: string): readonly (readonly [string, unknown])[] => {
  if (typeof value !== "object" || value === null) return []
  return Object.entries(value).flatMap(([key, inner]) => {
    const here = at === "" ? key : `${at}.${key}`
    return PORT_KEY.test(key) ? [[here, inner] as const] : portsIn(inner, here)
  })
}

export const tomlOf = (text: string): { readonly [key: string]: unknown } | string => {
  try {
    return parse(text) as { readonly [key: string]: unknown }
  } catch (error) {
    return `supabase/config.toml does not read as TOML: ${thrownWords(error)}`
  }
}

export const configProblemOf = (moved: string, project: string, block: number): string | null => {
  const read = tomlOf(moved)
  if (typeof read === "string") return read
  if (read.project_id !== project) return `supabase/config.toml does not name its project on a plain line: ${PLAINLY}`
  const base = portBase(block)
  const stray = portsIn(read, "").find(
    ([, port]) => !(typeof port === "number" && Number.isInteger(port) && port >= base && port < base + 100),
  )
  if (stray !== undefined)
    return `supabase/config.toml sets ${stray[0]} where the toolkit cannot move it into your own ports: ${PLAINLY}`
  if (!isRecord(read.db) || read.db.port === undefined) return `supabase/config.toml needs db.port: ${PLAINLY}`
  return null
}

// The section of the mail server, by the name the CLI gives it now and the one before.
const MAIL = ["local_smtp", "inbucket"] as const

// Without a port here the CLI publishes mail on a fixed one, which is the same in every block.
const withMailPort = (config: string): string => {
  const read = tomlOf(config)
  if (typeof read === "string") return config
  const section = MAIL.find((name) => read[name] !== undefined)
  if (section === undefined) return `${config}\n[inbucket]\nport = 54324\n`
  const settings = read[section]
  if (isRecord(settings) && settings.port !== undefined) return config
  return config.replace(new RegExp(`^[ \\t]*\\[${section}\\][ \\t]*(?:#.*)?$`, "m"), "$&\nport = 54324")
}

export const movedConfig = (config: string, project: string, block: number): string => {
  const moved = rewriteConfig(withMailPort(config), project, block)
  const problem = configProblemOf(moved, project, block)
  if (problem !== null) throw new Error(problem)
  return moved
}

export const portsOf = (config: string, block: number): readonly number[] =>
  portsIn(tomlOf(movedConfig(config, "leasehold", block)), "").map(([, port]) => port as number)

export const seedPathsOf = (config: string): readonly string[] => {
  const section = /^\[db\.seed\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(config)?.[1] ?? ""
  const listed = /sql_paths\s*=\s*\[([\s\S]*?)\]/.exec(section)
  if (listed === null) return ["./seed.sql"]
  return [...listed[1]!.matchAll(/"([^"]+)"|'([^']+)'/g)].map((match) => match[1] ?? match[2]!)
}

export const contentPathsOf = (config: string): readonly string[] =>
  [...config.matchAll(/^\s*content_path\s*=\s*(?:"([^"]+)"|'([^']+)')/gm)]
    .map((match) => (match[1] ?? match[2]!).replace(/^\.\//, ""))
    .filter((path) => !path.startsWith("/") && !path.split("/").includes("..") && !path.startsWith("supabase/"))

const listOf = (names: readonly string[]): string =>
  names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`

const byVersion = (left: string, right: string): number => left.length - right.length || left.localeCompare(right)

export const migrationProblemOf = (files: readonly string[]): string | null => {
  const versions = new Map<string, string[]>()
  files.forEach((file) => {
    const version = MIGRATION_FILE.exec(file)?.[1]
    if (version !== undefined) versions.set(version, [...(versions.get(version) ?? []), file])
  })
  const sorted = [...versions.keys()].sort(byVersion)
  const shared = sorted.find((version) => versions.get(version)!.length > 1)
  if (shared === undefined) return null
  return (
    `supabase/migrations has more than one migration with version ${shared}: ${listOf([...versions.get(shared)!].sort())}. ` +
    "Supabase records each version once, so the second one fails with a duplicate key and the database never comes up. " +
    `Give one of them a new, unused version (the newest here is ${sorted.at(-1)}), then ask again.`
  )
}

const linesOf = (text: string): readonly string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")

const clip = (text: string, most: number): string => (text.length <= most ? text : `${text.slice(0, most - 1)}…`)

const clipEnd = (text: string, most: number): string => (text.length <= most ? text : `…${text.slice(-(most - 1))}`)

export const causeOf = (said: string): string => {
  const lines = linesOf(said.replace(/\r\n?/g, "\n"))
  const at = lines.findIndex((line) => ERROR_LINE.test(line))
  if (at !== -1) return clip(lines.slice(Math.max(0, at - 1)).join("\n"), SAID_AT_MOST)
  return clipEnd(lines.join("\n"), SAID_AT_MOST)
}

const isDatabaseTrouble = (line: string): boolean =>
  !CLIENT_LINE.test(line) && SERVER_TROUBLE.some((pattern) => pattern.test(line))

export const databaseLinesOf = (logs: string): string =>
  clip(linesOf(logs).filter(isDatabaseTrouble).slice(-3).join("\n"), DATABASE_SAID_AT_MOST)

export const isPortTaken = (said: string): boolean => PORT_TAKEN.some((words) => said.includes(words))

// The port the line about it names, such as "Bind for 0.0.0.0:55022 failed".
export const takenPortOf = (said: string): number | null => {
  const line = said.split("\n").find(isPortTaken) ?? ""
  const port = /(?:\d+(?:\.\d+){3}|\[[0-9a-f:]*\]):(\d+)/i.exec(line)?.[1]
  return port === undefined ? null : Number(port)
}

const named = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null)

export const connectOf = (status: unknown, needs: Needs): Connect | string => {
  const fields = isRecord(status) ? status : {}
  const listed = Object.keys(fields).sort().join(", ") || "nothing"
  const dbUrl = named(fields.DB_URL)
  if (dbUrl === null) return `supabase status did not name the database URL (it named ${listed})`
  if (needs === "db") return { needs, dbUrl }
  const apiUrl = named(fields.API_URL) ?? named(fields.REST_URL)?.replace(/\/rest\/v1\/?$/, "") ?? null
  const anonKey = named(fields.ANON_KEY) ?? named(fields.PUBLISHABLE_KEY)
  const serviceRoleKey = named(fields.SERVICE_ROLE_KEY) ?? named(fields.SECRET_KEY)
  if (apiUrl === null || anonKey === null || serviceRoleKey === null)
    return `supabase status did not name the API, its keys and the database URL (it named ${listed})`
  return { needs, dbUrl, apiUrl, anonKey, serviceRoleKey }
}

export const OWN_NAME = "leasehold"

// Checks a login on the container network, given the password on stdin and the role as an argument.
export const LOGIN_CHECK =
  `IFS= read -r PGPASSWORD && export PGPASSWORD PGREQUIREAUTH=scram-sha-256 PGAPPNAME=${OWN_NAME} && ` +
  'exec psql -X -w -h "$(hostname)" -U "$1" -d postgres -Atqc "select session_user"'

// PostgREST runs a request for whoever sent it, and a scheduled job can send one too. pg_net gives
// up on a job's after five seconds, and Supabase ends any after eight unless the project says
// otherwise. So one that runs longer than this is a client's.
export const API_WORK_MS = 6_000

// For how many milliseconds the client that is at work has said nothing: 0 while a statement does
// something, longer where it waits for a lock, for its client or in an open transaction, and no
// number when no client is at work. The stack's own services log in under roles of their own.
// Scheduled jobs and Leasehold's login check name themselves.
export const workQuestion = (apiWorkMs = API_WORK_MS): string => `
select min(case when state in ('active', 'fastpath function call') and wait_event_type is distinct from 'Lock'
    and wait_event_type is distinct from 'Client'
    then 0 else extract(epoch from clock_timestamp() - state_change) * 1000 end)
  from pg_stat_activity
  where backend_type = 'client backend' and application_name not in ('pg_cron', '${OWN_NAME}')
    and (state in ('active', 'fastpath function call') or state like 'idle in transaction%')
    and usename !~ '^(supabase_.*|pg_.*|dashboard_user|pgbouncer)$'
    and (usename <> 'authenticator'
      or state = 'active' and clock_timestamp() - query_start > interval '${apiWorkMs} milliseconds');
`

export const silentFor = (answer: string): number | null =>
  /^-?\d+(\.\d+)?$/.test(answer.trim()) ? Math.max(0, Number(answer)) : null

export const apiKeys = (seed: string) => {
  const key = (name: string) => createHash("sha256").update(name).update(seed).digest("hex")
  return {
    jwt_secret: key("jwt"),
    publishable_key: `sb_publishable_${key("public").slice(0, 32)}`,
    secret_key: `sb_secret_${key("private").slice(0, 32)}`,
  }
}

export const privateApi = (config: string, seed: string): string => {
  const header = /^[ \t]*\[auth\][ \t]*(?:#.*)?$/m
  const keys = apiKeys(seed)
  const lines = Object.entries(keys)
    .map(([name, value]) => `${name} = "${value}"`)
    .join("\n")
  const moved = header.test(config) ? config.replace(header, `[auth]\n${lines}`) : `${config}\n[auth]\n${lines}\n`
  const parsed = tomlOf(moved)
  const auth = typeof parsed === "string" ? null : parsed.auth
  if (
    !isRecord(auth) ||
    Object.entries(keys).some(([key, value]) => auth[key] !== value) ||
    auth.anon_key ||
    auth.service_role_key ||
    auth.signing_keys_path
  )
    throw new Error("the database lease needs its own API keys. Check the auth settings in supabase/config.toml.")
  if (typeof parsed === "string" || !isRecord(parsed.api) || parsed.api.port === undefined)
    throw new Error("the database lease needs api.port in supabase/config.toml")
  return moved
}

export const signedFor = (token: string, secret: string): boolean => {
  const [header, payload, signature, extra] = token.split(".")
  if (!header || !payload || !signature || extra !== undefined) return false
  return createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url") === signature
}

export const isInBlock = (port: number, block: number): boolean => port >= portBase(block) && port < portBase(block + 1)

const inBlock = (address: string, block: number, protocols: readonly string[]): boolean => {
  const url = URL.parse(address)
  return (
    url !== null &&
    protocols.includes(url.protocol) &&
    !url.search &&
    !url.hash &&
    isInBlock(Number(url.port), block)
  )
}

export const belongsTo = (connect: Connect, block: number): boolean =>
  inBlock(connect.dbUrl, block, ["postgresql:", "postgres:"]) &&
  (connect.needs === "db" || inBlock(connect.apiUrl, block, ["http:", "https:"]))

// The container that publishes the port, among rows of "name|0.0.0.0:35022->5432/tcp, 0.0.0.0:80-81->80-81/tcp".
export const containerOn = (rows: readonly string[], port: number): string | null => {
  const publishes = (row: string) =>
    [...row.matchAll(/:(\d+)(?:-(\d+))?->/g)].some(([, from, to]) => port >= Number(from) && port <= Number(to ?? from))
  const row = rows.find(publishes)
  return row?.split("|")[0] ?? null
}

export const serves = (rows: readonly string[], container: string, address: string, target: number): boolean => {
  const url = URL.parse(address)
  if (url === null || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || !url.port) return false
  const bindings = rows.find((row) => row.startsWith(`${container}|`))?.split("|")[1]
  if (!bindings) return false
  const hosts = url.hostname === "[::1]" ? ["::", "[::]", "[::1]"] : ["0.0.0.0", "127.0.0.1"]
  return bindings
    .split(/,\s*/)
    .some((binding) => hosts.some((host) => binding === `${host}:${url.port}->${target}/tcp`))
}
