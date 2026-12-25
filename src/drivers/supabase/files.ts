import { createHash } from "node:crypto"
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises"
import { dirname, join, isAbsolute, normalize, relative } from "node:path"
import type { Needs } from "./connect.ts"
import { contentPathsOf, migrationProblemOf, movedConfig, privateApi } from "./project.ts"
import { envFilesOf, recipeOf } from "./checkout.ts"
import type { Launch } from "../../contracts/leases.ts"

export async function inside(root: string, name: string) {
  if (!name || isAbsolute(name) || name.split("/").includes("..")) throw new Error("Expected a path in the workspace")
  const file = join(root, name)
  let here = root
  for (const part of relative(root, file).split("/")) {
    here = join(here, part)
    const info = await lstat(here).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return null
    })
    if (info?.isSymbolicLink()) throw new Error("Supabase files cannot pass through a symbolic link")
  }
  return file
}

async function files(root: string, path = "supabase"): Promise<string[]> {
  const names: string[] = []
  for (const item of await readdir(join(root, path), { withFileTypes: true })) {
    if (path === "supabase" && [".temp", ".branches"].includes(item.name)) continue
    if (item.isSymbolicLink()) throw new Error("Supabase files must be plain files or directories")
    const name = join(path, item.name)
    if (item.isDirectory()) names.push(...(await files(root, name)))
    if (item.isFile()) names.push(name)
  }
  return names
}

// Inspect and copy the same inputs. A digest change while waiting must never
// publish a database seeded for a different checkout.
export async function inspect(launch: Launch, needs: Needs, destination?: string) {
  const workspace = await realpath(launch.workspace)
  const configPath = await inside(workspace, "supabase/config.toml")
  const config = await readFile(configPath, "utf8").catch(() => {
    throw new Error("This workspace needs supabase/config.toml")
  })
  movedConfig(config, "leasehold", 0)
  const recipe = recipeOf(launch.checkout, needs)
  if (recipe.seed.length && recipe.seedRequires) {
    await lstat(await inside(workspace, recipe.seedRequires)).catch(() => {
      throw new Error("Missing seed prerequisite " + recipe.seedRequires)
    })
  }
  const written = new Set(envFilesOf(recipe).map(({ path }) => normalize(path)))
  for (const path of written) {
    const info = await lstat(await inside(workspace, path)).catch(() => null)
    if (info && !info.isFile()) throw new Error("The env file " + path + " must be a regular file")
  }
  const names = await files(workspace)
  const problem = migrationProblemOf(
    names
      .filter((name) => /^supabase\/migrations\/[^/]+$/.test(name))
      .map((name) => name.slice("supabase/migrations/".length)),
  )
  if (problem) throw new Error(problem)
  for (const path of contentPathsOf(config)) {
    const file = await inside(workspace, path)
    if ((await lstat(file).catch(() => null))?.isFile()) names.push(path)
  }
  // Without other env files this is the digest leases already running were built with.
  const { otherEnvFiles, ...rest } = recipe
  const asked = [workspace, needs, rest, ...(otherEnvFiles.length ? [otherEnvFiles] : [])]
  const hash = createHash("sha256").update(JSON.stringify(asked))
  for (const file of [...new Set(names)].sort()) {
    const data = await readFile(await inside(workspace, file))
    // The lease's own lines would make its project look changed.
    if (!written.has(file)) hash.update(JSON.stringify([file, data.length])).update(data)
    if (destination && file !== "supabase/config.toml") {
      const out = join(destination, file)
      await mkdir(dirname(out), { recursive: true, mode: 0o700 })
      await writeFile(out, data, { mode: 0o600 })
    }
  }
  return { digest: hash.digest("hex"), recipe, config }
}

const configIn = (directory: string) => join(directory, "supabase", "config.toml")

// The config a stack was last started with, or null when it never was.
export const builtConfig = (directory: string): Promise<string | null> =>
  readFile(configIn(directory), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return null
  })

export async function configure(directory: string, config: string, id: string, slot: number, apiSeed: string | null) {
  const path = configIn(directory)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const moved = movedConfig(config, id, slot)
  await writeFile(path, apiSeed ? privateApi(moved, apiSeed) : moved, { mode: 0o600 })
}
