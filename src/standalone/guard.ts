import { fill, type Config } from "./config.ts"

// Tells whether a shell command should be refused, and what to say instead.
export const guardCommand = (
  config: Config,
  command: string,
): { readonly pool: string; readonly say: string } | null => {
  if (/^\s*(?:[^\s;&|]+\/)?leasehold\s+[^;&|\n`$()]*$/.test(command)) return null
  for (const pool of Object.values(config.pools)) {
    if (pool.guard === null) continue
    if (pool.guard.patterns.some((pattern) => new RegExp(pattern).test(command)))
      return { pool: pool.name, say: fill(pool.guard.say, { pool: pool.name }) }
  }
  return null
}
