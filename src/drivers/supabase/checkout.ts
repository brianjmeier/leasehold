import { NEEDS, isRecord, type Connect, type Needs } from "./project.ts"

export type EnvLine = { readonly name: string; readonly value: string }

export type Recipe = {
  readonly envFile: string
  readonly env: readonly EnvLine[]
  readonly seed: readonly string[]
  readonly seedNeeds: Needs
  readonly seedRequires: string
}

export const NO_RECIPE = {
  envFile: "",
  env: {},
  seed: [],
  seedNeeds: "db",
  seedRequires: "",
}

const FIELDS = ["envFile", "env", "seed", "seedNeeds", "seedRequires"] as const

const MARKS = ["dbUrl", "dbPort", "apiUrl", "anonKey", "serviceRoleKey"] as const

type Mark = (typeof MARKS)[number]

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

const MARKED = /\{([^{}]*)\}/g

const ACCEPTS = {
  envFile:
    'envFile is a path inside your worktree, such as ".env", that does not start with / and holds no "..", or "" for none',
  env: 'env is an object of names to values, such as {"SUPABASE_DB_URL": "{dbUrl}"}, or {} for none',
  seed: 'seed is a list of the words of the command, such as ["npm", "run", "db:seed"], or [] for none',
  seedNeeds: 'seedNeeds is one of "db", "auth" or "full": the least a lease must ask for when there is a seed',
  seedRequires:
    'seedRequires is a path inside your worktree the seed needs, such as "node_modules", that does not start with / and holds no "..", or "" for none',
} as const

const markList = MARKS.map((mark) => `{${mark}}`).join(", ")

const isInside = (path: unknown): path is string =>
  typeof path === "string" && (path === "" || (!path.startsWith("/") && !path.split("/").includes("..")))

const isMark = (named: string): named is Mark => (MARKS as readonly string[]).includes(named)

const envRefuses = (env: unknown): string | null => {
  if (!isRecord(env)) return ACCEPTS.env
  const wrong = Object.entries(env).map(([name, value]): string | null => {
    if (!NAME.test(name))
      return `env names "${name}", which is not a name: a name is letters, digits and _, and does not start with a digit`
    if (typeof value !== "string") return `env.${name} is not text: each value is text, such as "{dbUrl}"`
    if (/[\r\n]/.test(value)) return `env.${name} holds a line break: each value is one line`
    if (
      value.includes("{dbPort}") &&
      (value !== "{dbPort}" ||
        !Object.values(env).some((other) => typeof other === "string" && other.includes("{dbUrl}")))
    )
      return `env.${name} must use {dbUrl} for the lease login. {dbPort} can only be a separate port alongside it.`
    const unknown = [...value.matchAll(MARKED)].find((found) => !isMark(found[1]!))
    return unknown === undefined ? null : `env.${name} holds ${unknown[0]}, which is no mark: the marks are ${markList}`
  })
  return wrong.find((words) => words !== null) ?? null
}

const fieldRefuses = (field: (typeof FIELDS)[number], value: unknown): string | null => {
  if (field === "envFile" || field === "seedRequires") return isInside(value) ? null : ACCEPTS[field]
  if (field === "env") return envRefuses(value)
  if (field === "seed")
    return Array.isArray(value) && value.every((word) => typeof word === "string" && word !== "") ? null : ACCEPTS.seed
  return typeof value === "string" && (NEEDS as readonly string[]).includes(value) ? null : ACCEPTS.seedNeeds
}

export const recipeRefuses = (value: unknown): string | null => {
  if (!isRecord(value)) return `databases.checkout is an object with the fields ${FIELDS.join(", ")}`
  const missing = FIELDS.find((field) => !Object.hasOwn(value, field))
  if (missing !== undefined) return `${missing} is missing: ${ACCEPTS[missing]}`
  const wrong = FIELDS.map((field) => fieldRefuses(field, value[field])).find((words) => words !== null)
  if (wrong !== undefined) return wrong
  const extra = Object.keys(value).find((key) => !(FIELDS as readonly string[]).includes(key))
  return extra === undefined ? null : `${extra} is no field of databases.checkout: its fields are ${FIELDS.join(", ")}`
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
    const used = [...line.value.matchAll(MARKED)].map((found) => found[1] as Mark)
    if (used.some((mark) => marks[mark] === null)) return []
    return [
      {
        name: line.name,
        value: line.value.replace(MARKED, (_, mark: Mark) => marks[mark]!),
      },
    ]
  })
}

export function recipeOf(value: unknown, needs: Needs): Recipe {
  const raw = value ?? NO_RECIPE
  const why = recipeRefuses(raw)
  if (why) throw new Error(why)
  const fields = raw as typeof NO_RECIPE & { env: Record<string, string>; seedNeeds: Needs }
  const recipe = { ...fields, env: Object.entries(fields.env).map(([name, value]) => ({ name, value })) }
  const refusal = seedNeedsRefusal(recipe, needs)
  if (refusal) throw new Error(refusal)
  return recipe
}
