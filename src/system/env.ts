import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"

const BEGIN = (lease: string): string => `# >>> leasehold ${lease} >>>`
const END = (lease: string): string => `# <<< leasehold ${lease} <<<`

export const withoutBlock = (text: string, lease: string): string => {
  const lines = text.split("\n")
  const start = lines.indexOf(BEGIN(lease))
  const end = lines.indexOf(END(lease), start + 1)
  if (start === -1 || end === -1) return text
  lines.splice(start, end - start + 1)
  return lines.join("\n")
}

// Writes values into an env file between markers that name the lease: lines a person
// wrote stay, and a later value for the same key wins over the one above it.
export const withBlock = (text: string, lease: string, values: Readonly<Record<string, string>>): string => {
  const kept = withoutBlock(text, lease).replace(/\n*$/, "")
  const body = Object.entries(values).map(([k, v]) => `${k}=${/[\s#"'$]/.test(v) ? JSON.stringify(v) : v}`)
  return `${kept === "" ? "" : `${kept}\n`}${BEGIN(lease)}\n${body.join("\n")}\n${END(lease)}\n`
}

// Serialize edits to a shared env file and never replace a file we could not read.
const edits = new Map<string, Promise<void>>()
const editEnv = async (file: string, update: (before: string) => string, unlinkEmpty=false): Promise<void> => {
  const path = resolve(file)
  const edit = (edits.get(path) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const info = await lstat(path).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err
        return null
      })
      if (info && !info.isFile()) throw new Error("env file must be a regular file")
      const before = info ? await readFile(path, "utf8") : ""
      const after = update(before)
      if (before === after) return
      if(unlinkEmpty&&after===""){await rm(path,{force:true});return}
      await mkdir(dirname(path), { recursive: true })
      const temp = path + ".leasehold-" + process.pid
      await writeFile(temp, after, { mode: info ? info.mode & 0o777 : 0o600, flag: "wx" })
      try {
        await rename(temp, path)
      } finally {
        await rm(temp, { force: true })
      }
    })
  edits.set(path, edit)
  try {
    await edit
  } finally {
    if (edits.get(path) === edit) edits.delete(path)
  }
}

export async function writeEnv(path: string, lease: string, values: Readonly<Record<string, string>>) {
  try {
    await editEnv(path, (before) => withBlock(before, lease, values))
    return null
  } catch (error) {
    return (error as Error).message
  }
}

export async function clearEnv(path: string, lease: string,unlinkEmpty=false) {
  await editEnv(path, (before) => withoutBlock(before, lease),unlinkEmpty).catch((err) =>
    process.stderr.write("leasehold env cleanup: " + err.message + "\n"),
  )
}
