import { normalize } from "node:path/posix"
import { NEEDS, isRecord, loginAs, type Connect, type Needs } from "./connect.ts"

export { NEEDS }

export type EnvLine = { readonly name: string; readonly value: string }

export type EnvFile = { readonly path: string; readonly env: readonly EnvLine[] }

export type Recipe = {
  readonly envFile: string
  readonly env: readonly EnvLine[]
  readonly otherEnvFiles: readonly EnvFile[]
  readonly seed: readonly string[]
  readonly seedNeeds: Needs
  readonly seedRequires: string
}

export const NO_RECIPE = {
  envFile: "",
  env: {},
  otherEnvFiles: {},
  seed: [],
  seedNeeds: "db",
  seedRequires: "",
}

const FIELDS = ["envFile", "env", "otherEnvFiles", "seed", "seedNeeds", "seedRequires"] as const

// Recipes written before this field have none.
const ADDED = "otherEnvFiles"

const MARKS = ["dbUrl", "dbPort", "apiUrl", "anonKey", "serviceRoleKey"] as const

type Mark = (typeof MARKS)[number]

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

const MARKED = /\{([^{}]*)\}/g

const ROLE_MARK = /^dbUrl:([A-Za-z_][A-Za-z0-9_-]{0,62})$/

const NOT_THE_REPOSITORYS = /^(supabase_.*|pg_.*|authenticator|anon|authenticated|service_role|dashboard_user|pgbouncer)$/

const ACCEPTS = {
  envFile:
    'envFile is a path inside your worktree, such as ".env", that does not start with / and holds no "..", or "" for none',
  env: 'env is an object of names to values, such as {"SUPABASE_DB_URL": "{dbUrl}"}, or {} for none',
  otherEnvFiles:
    'otherEnvFiles is an object of paths inside your worktree to the env each file holds, such as {"apps/web/.env.local": {"DATABASE_URL": "{dbUrl}"}}, or {} for none',
  seed: 'seed is a list of the words of the command, such as ["npm", "run", "db:seed"], or [] for none',
  seedNeeds: 'seedNeeds is one of "db", "auth" or "full": the least a lease must ask for when there is a seed',
  seedRequires:
    'seedRequires is a path inside your worktree the seed needs, such as "node_modules", that does not start with / and holds no "..", or "" for none',
} as const

const markList = [...MARKS.map((mark) => `{${mark}}`), "{dbUrl:role} for another role's login"].join(", ")

const isInside = (path: unknown): path is string =>
  typeof path === "string" && (path === "" || (!path.startsWith("/") && !path.split("/").includes("..")))

const isMark = (named: string): named is Mark => (MARKS as readonly string[]).includes(named)

const roleOf = (named: string): string | null => ROLE_MARK.exec(named)?.[1] ?? null

const marksIn = (value: string): readonly string[] => [...value.matchAll(MARKED)].map((found) => found[1]!)

const holdsLogin = (value: unknown): boolean =>
  typeof value === "string" && marksIn(value).some((mark) => mark === "dbUrl" || roleOf(mark) !== null)

const markRefuses = (mark: string): string | null => {
  const role = roleOf(mark)
  if (role === null) return isMark(mark) ? null : `holds {${mark}}, which is no mark: the marks are ${markList}`
  if (role === "postgres") return `holds {${mark}}: {dbUrl} is that login`
  return NOT_THE_REPOSITORYS.test(role)
    ? `holds {${mark}}, but ${role} belongs to Supabase or PostgreSQL, so its login stays as it is: use {dbUrl}, and set role ${role} in the session if you need it`
    : null
}

const envRefuses = (env: unknown): string | null => {
  if (!isRecord(env)) return ACCEPTS.env
  const wrong = Object.entries(env).map(([name, value]): string | null => {
    if (!NAME.test(name))
      return `env names "${name}", which is not a name: a name is letters, digits and _, and does not start with a digit`
    if (typeof value !== "string") return `env.${name} is not text: each value is text, such as "{dbUrl}"`
    if (/[\r\n]/.test(value)) return `env.${name} holds a line break: each value is one line`
    if (value.includes("{dbPort}") && (value !== "{dbPort}" || !Object.values(env).some(holdsLogin)))
      return `env.${name} must use {dbUrl} for the lease login, or {dbUrl:app_user} for the login of a role such as app_user. {dbPort} can only be a separate port alongside one.`
    const wrong = marksIn(value)
      .map(markRefuses)
      .find((words) => words !== null)
    return wrong === undefined ? null : `env.${name} ${wrong}`
  })
  return wrong.find((words) => words !== null) ?? null
}

const otherEnvFilesRefuses = (files: unknown): string | null => {
  const isFile = (path: string) => isInside(path) && normalize(path) !== "." && !path.endsWith("/")
  if (!isRecord(files) || !Object.keys(files).every(isFile))
    return ACCEPTS.otherEnvFiles
  const wrong = Object.entries(files)
    .map(([path, env]) => [path, envRefuses(env)] as const)
    .find(([, words]) => words !== null)
  return wrong === undefined ? null : `otherEnvFiles["${wrong[0]}"]: ${wrong[1]}`
}

const namedTwice = (value: Record<string, unknown>): string | null => {
  const paths = [value.envFile as string, ...Object.keys(value[ADDED] ?? {})]
    .filter((path) => path !== "")
    .map(normalize)
  // .env and .ENV are one file on a Mac.
  const plain = paths.map((path) => path.toLowerCase())
  const twice = paths.find((_, at) => plain.indexOf(plain[at]!) !== at)
  return twice === undefined ? null : `${twice} is named more than once: give each env file all of its lines in one place`
}

const fieldRefuses = (field: (typeof FIELDS)[number], value: unknown): string | null => {
  if (field === "envFile" || field === "seedRequires") return isInside(value) ? null : ACCEPTS[field]
  if (field === "env") return envRefuses(value)
  if (field === ADDED) return value === undefined ? null : otherEnvFilesRefuses(value)
  if (field === "seed")
    return Array.isArray(value) && value.every((word) => typeof word === "string" && word !== "") ? null : ACCEPTS.seed
  return typeof value === "string" && (NEEDS as readonly string[]).includes(value) ? null : ACCEPTS.seedNeeds
}

export const recipeRefuses = (value: unknown): string | null => {
  if (!isRecord(value)) return `databases.checkout is an object with the fields ${FIELDS.join(", ")}`
  const missing = FIELDS.find((field) => field !== ADDED && !Object.hasOwn(value, field))
  if (missing !== undefined) return `${missing} is missing: ${ACCEPTS[missing]}`
  const wrong = FIELDS.map((field) => fieldRefuses(field, value[field])).find((words) => words !== null)
  if (wrong !== undefined) return wrong
  const extra = Object.keys(value).find((key) => !(FIELDS as readonly string[]).includes(key))
  return extra === undefined
    ? namedTwice(value)
    : `${extra} is no field of databases.checkout: its fields are ${FIELDS.join(", ")}`
}

export const commandWords = (seed: readonly string[]): string => seed.join(" ")

const covers = (asked: Needs, least: Needs): boolean => NEEDS.indexOf(asked) >= NEEDS.indexOf(least)

export const seedNeedsRefusal = (recipe: Recipe, needs: Needs): string | null => {
  if (recipe.seed.length === 0 || covers(needs, recipe.seedNeeds)) return null
  const enough = NEEDS.filter((one) => covers(one, recipe.seedNeeds)).join(" or ")
  return `the seed here (${commandWords(recipe.seed)}) needs ${recipe.seedNeeds}: ask with needs ${enough}`
}

export const seedMissingWords = (recipe: Recipe, worktree: string): string =>
  `Your worktree ${worktree} has no ${recipe.seedRequires}, which the seed (${commandWords(recipe.seed)}) needs. Make it, then ask again.`

const marksOf = (connect: Connect): { readonly [M in Mark]: string | null } => {
  const port = new URL(connect.dbUrl).port
  const api = connect.needs === "db" ? null : connect
  return {
    dbUrl: connect.dbUrl,
    dbPort: port === "" ? null : port,
    apiUrl: api?.apiUrl ?? null,
    anonKey: api?.anonKey ?? null,
    serviceRoleKey: api?.serviceRoleKey ?? null,
  }
}

export const linesFor = (env: readonly EnvLine[], connect: Connect): readonly EnvLine[] => {
  const marks = marksOf(connect)
  return env.flatMap((line): readonly EnvLine[] => {
    const valueOf = (mark: string): string | null => {
      const role = roleOf(mark)
      return role === null ? marks[mark as Mark] : loginAs(connect.dbUrl, role)
    }
    if (marksIn(line.value).some((mark) => valueOf(mark) === null)) return []
    return [
      {
        name: line.name,
        value: line.value.replace(MARKED, (_, mark: string) => valueOf(mark)!),
      },
    ]
  })
}

export const envFilesOf = ({ envFile, env, otherEnvFiles }: Recipe): readonly EnvFile[] => [
  ...(envFile === "" ? [] : [{ path: envFile, env }]),
  ...otherEnvFiles,
]

export const rolesOf = ({ env, otherEnvFiles }: Recipe): readonly string[] => [
  ...new Set(
    [env, ...otherEnvFiles.map((file) => file.env)]
      .flat()
      .flatMap(({ value }) => marksIn(value))
      .flatMap((mark) => roleOf(mark) ?? []),
  ),
]

type Written = Omit<Recipe, "env" | "otherEnvFiles"> & {
  readonly env: Readonly<Record<string, string>>
  readonly otherEnvFiles?: Readonly<Record<string, Readonly<Record<string, string>>>>
}

const envLines = (env: Readonly<Record<string, string>>): readonly EnvLine[] =>
  Object.entries(env).map(([name, value]) => ({ name, value }))

// Reads a recipe recipeRefuses accepts.
export const readRecipe = (value: unknown): Recipe => {
  const written = value as Written
  return {
    ...written,
    env: envLines(written.env),
    otherEnvFiles: Object.entries(written.otherEnvFiles ?? {}).map(([path, env]) => ({ path, env: envLines(env) })),
  }
}

export function recipeOf(value: unknown, needs: Needs): Recipe {
  const raw = value ?? NO_RECIPE
  const why = recipeRefuses(raw)
  if (why) throw new Error(why)
  const recipe = readRecipe(raw)
  const refusal = seedNeedsRefusal(recipe, needs)
  if (refusal) throw new Error(refusal)
  return recipe
}
