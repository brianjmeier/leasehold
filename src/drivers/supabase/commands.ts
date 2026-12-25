import { execFile } from "node:child_process"
import { PROJECT_LABEL, causeOf, isPortTaken, takenPortOf } from "./project.ts"

const BASE = ["PATH", "HOME", "USER", "TMPDIR"]
const PASSED = [...BASE, "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "XDG_CONFIG_HOME"]
export function run(
  program: string,
  args: string[],
  opts: { cwd?: string; input?: string; timeout?: number; seedEnv?: Record<string, string> } = {},
): Promise<string> {
  const keys = opts.seedEnv ? BASE : PASSED
  const env = { ...Object.fromEntries(keys.map((k) => [k, process.env[k]])), ...opts.seedEnv }
  return new Promise((resolve, reject) => {
    const child = execFile(
      program,
      args,
      { cwd: opts.cwd ?? "/", env, timeout: opts.timeout ?? 60000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout.trim())
        if (opts.seedEnv) return reject(new Error("The configured checkout seed command failed"))
        if (error.code === "ENOENT") return reject(new Error("Executable unavailable: " + program))
        const output = stderr + "\n" + stdout
        if (isPortTaken(output.toLowerCase())) return reject(new PortBusy(takenPortOf(output.toLowerCase())))
        // Never include CLI status output, connection strings, seed commands or passwords in logs.
        const hint =
          args[0] === "start"
            ? causeOf(stderr).replace(/(postgres(?:ql)?:\/\/|eyJ|sb_secret_)[^\s]+/gi, "[private]")
            : ""
        reject(new Error(program + " " + args[0] + " failed" + (hint ? " — " + hint : "")))
      },
    )
    child.stdin?.on("error", () => {})
    child.stdin?.end(opts.input)
  })
}
export class PortBusy extends Error {
  readonly port: number | null
  constructor(port: number | null) {
    super(port === null ? "A Supabase port is already allocated" : `Port ${port} is already allocated`)
    this.port = port
  }
}
export const docker = (...args: string[]) => run("docker", args)
export const label = (project: string) => "label=" + PROJECT_LABEL + "=" + project
export const lines = (value: string) => value.split(/\r?\n/).filter(Boolean)
export const containers = async (project: string) => lines(await docker("ps", "-aq", "--filter", label(project)))
const volumes = async (project: string) => lines(await docker("volume", "ls", "-q", "--filter", label(project)))
const networks = async (project: string) => lines(await docker("network", "ls", "-q", "--filter", label(project)))
export async function existsProject(project: string) {
  return (
    (await containers(project)).length > 0 ||
    (await volumes(project)).length > 0 ||
    (await networks(project)).length > 0
  )
}
export async function removeProject(project: string) {
  if (!/^lh-[a-f0-9]{16}-l-[a-f0-9]{8}$/.test(project)) throw new Error("Unrecognized Leasehold project")
  const ids = await containers(project)
  if (ids.length) await docker("rm", "-f", ...ids)
  const data = await volumes(project)
  if (data.length) await docker("volume", "rm", ...data)
  const net = await networks(project)
  if (net.length) await docker("network", "rm", ...net)
  if (await existsProject(project)) throw new Error("The previous stack has not finished closing")
}
