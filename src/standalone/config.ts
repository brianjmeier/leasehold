import { CHROME, chromeArgs } from "../core/chrome.ts"
// What a machine's pools are. Everything a pool does is described here, so a new kind
// of resource is a config entry, not code.
import { ANSWER_WITHIN_MS, ASK_AFTER_MS, MINUTE, SPARED_MS } from "../core/policy.ts"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type ReadyCheck =
  | { readonly http: string; readonly status?: number }
  | { readonly tcp: string }
  | { readonly command: string }

export type Activity = { readonly cdp: string } | { readonly command: string }

export type Variant = {
  // argv, each element templated. Runs detached in its own process group.
  readonly start: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly ready: ReadyCheck | null
  readonly readyTimeoutMs: number
  // Shell command run on take-down, before the process group is killed (e.g. `docker rm -f`).
  readonly stop: string | null
  // What the holder gets back: connection details, also written to an env file on request.
  readonly outputs: Readonly<Record<string, string>>
  // Prints a fingerprint of current use; a change counts as use. Optional.
  readonly activity: Activity | null
  readonly readyMessage: string | null
}

export type Guard = {
  // Regexes tested against a shell command an agent is about to run.
  readonly patterns: readonly string[]
  // What the agent is told instead. Templated with {pool}.
  readonly say: string
}

export type Contention = {
  readonly askAfterMs: number
  readonly answerWithinMs: number
  readonly unanswered: "release" | "spare"
  readonly spareMs: number
}

export type Pool = {
  readonly host?: string
  readonly driver?: "chrome" | "supabase" | "server" | "host"
  readonly checkout?: unknown
  readonly command?: string
  readonly readyPath?: string
  readonly executable?: string
  readonly name: string
  readonly description: string
  // dedicated: one instance per lease. shared: leases of a variant share one instance.
  readonly mode: "dedicated" | "shared"
  readonly maxRunning: number
  readonly idleMs: number
  // release: an idle lease ends. stop: its instance is taken down but the lease and its
  // workdir stay, and the next ask or `using` brings it back (for things with data).
  readonly idlePolicy: "release" | "stop"
  // When the pool is full and someone waits, the least recently used holder is asked
  // whether it still needs its instance; no answer in time releases it or spares it.
  readonly contention: Contention | null
  // A shared instance with no leases left stays up this long in case someone asks again.
  readonly lingerMs: number
  readonly maxMemoryMb: number | null
  readonly basePort: number
  readonly portStride: number
  readonly slots: number
  readonly defaultVariant: string
  readonly variants: Readonly<Record<string, Variant>>
  readonly guard: Guard | null
  // For instances that live outside the process tree (containers): list and remove by lease id.
  readonly sweep: { readonly list: string; readonly remove: string } | null
  // Regex over command lines of processes that carry no lease marker: reported as possible strays.
  readonly strays: string | null
}

export type Config = {
  readonly home: string
  readonly tickMs: number
  readonly sweepEveryMs: number
  readonly sweepGraceMs: number
  readonly pools: Readonly<Record<string, Pool>>
}

type Raw = Record<string, unknown>

const isRaw = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value)

export class ConfigError extends Error {}

const fail = (where: string, why: string): never => {
  throw new ConfigError(`${where}: ${why}`)
}

const str = (raw: Raw, key: string, where: string, fallback?: string): string => {
  const value = raw[key]
  if (value === undefined && fallback !== undefined) return fallback
  return typeof value === "string" ? value : fail(`${where}.${key}`, "must be a string")
}

const optStr = (raw: Raw, key: string, where: string): string | null =>
  raw[key] === undefined || raw[key] === null ? null : str(raw, key, where)

const num = (raw: Raw, key: string, where: string, fallback: number, least = 0): number => {
  const value = raw[key] ?? fallback
  return typeof value === "number" && Number.isSafeInteger(value) && value >= least
    ? value
    : fail(`${where}.${key}`, `must be a number >= ${least}`)
}

const strMap = (raw: Raw, key: string, where: string): Record<string, string> => {
  const value = raw[key] ?? {}
  if (!isRaw(value)) return fail(`${where}.${key}`, "must be an object of strings")
  for (const [k, v] of Object.entries(value))
    if (typeof v !== "string") fail(`${where}.${key}.${k}`, "must be a string")
  return value as Record<string, string>
}

const strList = (value: unknown, where: string): string[] =>
  Array.isArray(value) && value.every((one) => typeof one === "string")
    ? (value as string[])
    : fail(where, "must be a list of strings")

const readyOf = (value: unknown, where: string): ReadyCheck | null => {
  if (value === undefined || value === null) return null
  if (!isRaw(value)) return fail(where, "must be {http}, {tcp} or {command}")
  if (typeof value.http === "string")
    return { http: value.http, ...(typeof value.status === "number" ? { status: value.status } : {}) }
  if (typeof value.tcp === "string") return { tcp: value.tcp }
  if (typeof value.command === "string") return { command: value.command }
  return fail(where, "must be {http}, {tcp} or {command}")
}

const activityOf = (value: unknown, where: string): Activity | null => {
  if (value === undefined || value === null) return null
  if (isRaw(value) && typeof value.cdp === "string") return { cdp: value.cdp }
  if (isRaw(value) && typeof value.command === "string") return { command: value.command }
  return fail(where, "must be {cdp} or {command}")
}

const variantOf = (raw: unknown, where: string, managed = false): Variant => {
  if (!isRaw(raw)) return fail(where, "must be an object")
  const start = managed
    ? []
    : typeof raw.start === "string"
      ? ["sh", "-c", raw.start]
      : strList(raw.start, `${where}.start`)
  if (!managed && start.length === 0) fail(`${where}.start`, "must not be empty")
  return {
    start,
    env: strMap(raw, "env", where),
    ready: readyOf(raw.ready, `${where}.ready`),
    readyTimeoutMs: num(raw, "readyTimeoutMs", where, 60_000, 100),
    stop: optStr(raw, "stop", where),
    outputs: strMap(raw, "outputs", where),
    activity: activityOf(raw.activity, `${where}.activity`),
    readyMessage: optStr(raw, "readyMessage", where),
  }
}

const poolOf = (name: string, raw: unknown): Pool => {
  const where = `pools.${name}`
  if (!/^[a-z][a-z0-9_-]*$/.test(name)) fail(where, "name must be lowercase letters, digits, - or _")
  if (!isRaw(raw)) return fail(where, "must be an object")
  if (
    raw.driver !== undefined &&
    (typeof raw.driver !== "string" || !["chrome", "supabase", "server"].includes(raw.driver))
  )
    return fail(where, "unknown resource driver")
  if (
    raw.driver === "supabase" &&
    (name !== "supabase" ||
      raw.mode !== "dedicated" ||
      raw.idlePolicy !== "stop" ||
      raw.basePort !== 35000 ||
      raw.portStride !== 100 ||
      raw.slots !== 100)
  )
    return fail(where, "the built-in supabase driver needs its dedicated port range and stop policy")
  const variantsRaw = raw.variants
  if (!isRaw(variantsRaw) || Object.keys(variantsRaw).length === 0)
    return fail(`${where}.variants`, "must name at least one variant")
  const variants = Object.fromEntries(
    Object.entries(variantsRaw).map(([v, one]) => [
      v,
      variantOf(one, where + ".variants." + v, raw.driver === "server" || raw.driver === "supabase"),
    ]),
  )
  const defaultVariant = str(raw, "defaultVariant", where, Object.keys(variants)[0])
  if (!Object.hasOwn(variants, defaultVariant))
    fail(`${where}.defaultVariant`, `names no variant (${Object.keys(variants).join(", ")})`)
  const mode = str(raw, "mode", where, "dedicated")
  if (mode !== "dedicated" && mode !== "shared") fail(`${where}.mode`, "must be dedicated or shared")
  if (raw.driver && mode === "shared") return fail(where, "workspace drivers require dedicated instances")
  const guardRaw = raw.guard
  const guard: Guard | null = isRaw(guardRaw)
    ? {
        patterns: strList(guardRaw.patterns, `${where}.guard.patterns`).map((p) => {
          try {
            new RegExp(p)
          } catch (error) {
            fail(`${where}.guard.patterns`, `${p} is not a regex: ${(error as Error).message}`)
          }
          return p
        }),
        say: str(
          guardRaw,
          "say",
          `${where}.guard`,
          `Do not start this yourself: lease it from the {pool} pool with the lease tool (or \`leasehold lease {pool}\`) and release it when done.`,
        ),
      }
    : null
  const sweepRaw = raw.sweep
  const sweep = isRaw(sweepRaw)
    ? { list: str(sweepRaw, "list", `${where}.sweep`), remove: str(sweepRaw, "remove", `${where}.sweep`) }
    : null
  const idlePolicy = str(raw, "idlePolicy", where, "release")
  if (idlePolicy !== "release" && idlePolicy !== "stop") fail(`${where}.idlePolicy`, "must be release or stop")
  if (idlePolicy === "stop" && mode === "shared") fail(where, "stop requires a dedicated workdir")
  const contentionRaw = raw.contention === undefined ? {} : raw.contention
  let contention: Contention | null = null
  if (contentionRaw !== false && contentionRaw !== null) {
    if (!isRaw(contentionRaw)) fail(`${where}.contention`, "must be an object or false")
    const c = contentionRaw as Raw
    const unanswered = str(c, "unanswered", `${where}.contention`, "release")
    if (unanswered !== "release" && unanswered !== "spare")
      fail(`${where}.contention.unanswered`, "must be release or spare")
    contention = {
      askAfterMs: num(c, "askAfterMs", `${where}.contention`, ASK_AFTER_MS),
      answerWithinMs: num(c, "answerWithinMs", `${where}.contention`, ANSWER_WITHIN_MS),
      unanswered: unanswered as "release" | "spare",
      spareMs: num(c, "spareMs", `${where}.contention`, SPARED_MS),
    }
  }
  const maxMemoryMb =
    raw.maxMemoryMb === undefined || raw.maxMemoryMb === null ? null : num(raw, "maxMemoryMb", where, 0, 1)
  return {
    name,
    driver: raw.driver as Pool["driver"],
    checkout: raw.checkout,
    command: optStr(raw, "command", where) ?? undefined,
    readyPath: optStr(raw, "readyPath", where) ?? undefined,
    executable: optStr(raw, "executable", where) ?? undefined,
    description: str(raw, "description", where, ""),
    mode: mode as "dedicated" | "shared",
    maxRunning: num(raw, "maxRunning", where, 4, 1),
    idleMs: num(raw, "idleMs", where, 30 * MINUTE, 1_000),
    idlePolicy: idlePolicy as "release" | "stop",
    contention,
    lingerMs: num(raw, "lingerMs", where, 0),
    maxMemoryMb,
    basePort: num(raw, "basePort", where, 0),
    portStride: num(raw, "portStride", where, 1, 1),
    slots: num(raw, "slots", where, 32, 1),
    defaultVariant,
    variants,
    guard,
    sweep,
    strays: optStr(raw, "strays", where),
  }
}

// Shipped so a machine gets a browser pool with no config at all. A config file's pool of
// the same name replaces it whole; `"chrome": null` removes it.
export const BUILTIN_POOLS: Readonly<Record<string, unknown>> = {
  chrome: {
    driver: "chrome",
    description:
      "Chrome/Chromium for browser automation over CDP (Playwright connectOverCDP, puppeteer.connect, agent-browser --cdp).",
    mode: "dedicated",
    maxRunning: CHROME.maxRunning,
    slots: CHROME.slots,
    idleMs: CHROME.idleMs,
    maxMemoryMb: CHROME.maxMemoryMb,
    basePort: CHROME.basePort,
    defaultVariant: "headless",
    variants: Object.fromEntries(
      CHROME.modes.map((v) => [
        v,
        {
          start: ["{chrome}", ...chromeArgs(v, "{port}", "{workdir}/profile", "--leasehold-lease={instance}")],
          ready: { http: "http://127.0.0.1:{port}/json/version" },
          readyTimeoutMs: CHROME.readyTimeoutMs,
          activity: { cdp: "http://127.0.0.1:{port}" },
          outputs: { CDP_URL: "http://127.0.0.1:{port}" },
          readyMessage:
            'Your {variant} Chrome is ready at {CDP_URL}. Connect to it (Playwright: chromium.connectOverCDP("{CDP_URL}"); agent-browser: --cdp {port}) and open your own context. Do not launch another browser. Release lease {lease} when done.',
        },
      ]),
    ),
    guard: {
      patterns: [
        "(^|[\\s;&|/'\"])(google-chrome(-stable)?|chromium(-browser)?|chrome|Google Chrome( for Testing)?)['\"]?\\s+(?!--?(version|help)\\b)(--?[a-z]|https?:|about:|file:)",
        "(^|[\\s;&|])(npx|bunx|pnpm\\s+exec|pnpm\\s+dlx)?\\s*playwright\\s+(open|codegen|cr|chromium|screenshot|pdf)\\b",
        "(^|[\\s;&|])agent-browser\\s+(open|launch|start)\\b(?!.*--cdp)",
      ],
      say: "Launching a browser directly is not allowed here: browsers started by agents were never closed and exhausted this machine's memory. Lease one from the {pool} pool with the lease tool (or `leasehold lease {pool}`), connect over CDP, and release it when done.",
    },
    strays: "(chrome|chromium)[^ ]*\\s.*--remote-debugging-port",
  },
  supabase: {
    driver: "supabase",
    description: "A private Supabase project from this workspace. Release deletes its data.",
    mode: "dedicated",
    idlePolicy: "stop",
    maxRunning: 8,
    idleMs: 2 * 60 * MINUTE,
    basePort: 35000,
    portStride: 100,
    slots: 100,
    variants: Object.fromEntries(
      ["db", "auth", "full"].map((needs) => [
        needs,
        {
          readyTimeoutMs: 900000,
          readyMessage: "Private Supabase {variant} database is ready. Use DATABASE_URL from the lease outputs.",
        },
      ]),
    ),
  },
  server: {
    driver: "server",
    description: "Workspace development server. Set the trusted server command in Leasehold configuration.",
    maxRunning: 4,
    basePort: 14000,
    slots: 32,
    maxMemoryMb: 2048,
    variants: {
      dev: { outputs: { URL: "http://127.0.0.1:{port}" }, readyTimeoutMs: 30000 },
    },
  },
}

export const defaultHome = (): string =>
  process.env.LEASEHOLD_HOME ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "leasehold")

export const defaultConfigPath = (): string =>
  process.env.LEASEHOLD_CONFIG ??
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "leasehold", "config.json")

export const parseConfig = (raw: unknown, home: string): Config => {
  const top: Raw = raw === undefined ? {} : isRaw(raw) ? raw : fail("config", "must be an object")
  const poolsRaw = top.pools ?? {}
  if (!isRaw(poolsRaw)) fail("pools", "must be an object")
  const merged: Raw = top.builtins === false ? {} : { ...BUILTIN_POOLS }
  for (const [name, value] of Object.entries(poolsRaw as Raw)) {
    if (value === null) delete merged[name]
    else if (isRaw(value) && !Object.hasOwn(value, "variants") && isRaw(merged[name]))
      merged[name] = { ...merged[name], ...value }
    else merged[name] = value
  }
  return {
    home: typeof top.home === "string" ? top.home : home,
    tickMs: num(top, "tickMs", "config", 5_000, 50),
    sweepEveryMs: num(top, "sweepEveryMs", "config", MINUTE, 100),
    sweepGraceMs: num(top, "sweepGraceMs", "config", 2 * MINUTE, 0),
    pools: Object.fromEntries(Object.entries(merged).map(([name, value]) => [name, poolOf(name, value)])),
  }
}

export const loadConfig = (path = defaultConfigPath(), home = defaultHome()): Config => {
  if (!existsSync(path)) return parseConfig(undefined, home)
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new ConfigError(`${path} is not valid JSON: ${(error as Error).message}`)
  }
  return parseConfig(raw, home)
}

// {name} placeholders; unknown names are left as they are so a shell `${VAR}` survives.
export const fill = (template: string, vars: Readonly<Record<string, string>>): string =>
  template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, key: string) =>
    Object.hasOwn(vars, key) ? (vars[key] as string) : whole,
  )

export const socketPath = (home: string): string => process.env.LEASEHOLD_SOCKET ?? join(home, "leasehold.sock")
