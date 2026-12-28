#!/usr/bin/env node
// Answers as docker and as the Supabase CLI for the driver, keeping each project's port and each role's password.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

const file = join(dirname(process.argv[1]), "servers.json")
// One at a time, so that two engines never write over each other's servers.
const lock = join(dirname(file), "lock")
for (;;)
  try {
    mkdirSync(lock)
    break
  } catch {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
  }
process.on("exit", () => rmdirSync(lock))
const servers = JSON.parse(readFileSync(file, "utf8"))
const save = () => writeFileSync(file, JSON.stringify(servers))
const said = (name) => {
  const path = join(dirname(file), name)
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []
}
const args = process.argv.slice(2)
const fail = (why) => {
  process.stderr.write(why + "\n")
  process.exit(1)
}

// The API of a project that starts one, which has keys in its config.
const apiOf = (config) =>
  config.includes("publishable_key") && {
    port: /\[api\]\nport=(\d+)/.exec(config)[1],
    publishable: /publishable_key = "(.*)"/.exec(config)[1],
    secret: /secret_key = "(.*)"/.exec(config)[1],
  }

if (basename(process.argv[1]) === "supabase") {
  if (said("failing").includes(args[0])) fail(args[0] + " does not work here")
  const project = join(args[args.indexOf("--workdir") + 1], "supabase")
  const config = readFileSync(join(project, "config.toml"), "utf8")
  const id = /project_id = "(.*)"/.exec(config)[1]
  if (args[0] === "start") {
    const roles = { postgres: "postgres" }
    for (const name of readdirSync(join(project, "migrations")))
      for (const [, role, password] of readFileSync(join(project, "migrations", name), "utf8").matchAll(
        /create role (\w+)(?: login password '(.*)')?;/g,
      ))
        roles[role] = password ?? null
    const port = /\[db\]\nport=(\d+)/.exec(config)[1]
    appendFileSync(join(dirname(file), "starts"), port + "\n")
    const other = Object.entries(servers).some(([name, one]) => name !== id && one.running && one.port === port)
    // A port the config does not name, as a service would take one by default.
    const own = said("default-port")[0]
    if (own) fail(`failed to start docker container: Bind for 0.0.0.0:${own} failed: port is already allocated`)
    if (other || said("grabbed").includes(port))
      fail(`failed to start docker container: Bind for 0.0.0.0:${port} failed: port is already allocated`)
    // The real CLI leaves a running project as it is, on the ports it has.
    if (!servers[id]?.running) servers[id] = { roles, ...servers[id], port, api: apiOf(config), running: true, lost: false }
    save()
  }
  if (args[0] === "stop") {
    servers[id].running = false
    save()
  }
  if (args[0] === "status")
    console.log(
      JSON.stringify({
        DB_URL: `postgresql://postgres:postgres@127.0.0.1:${servers[id].port}/postgres`,
        ...(servers[id].api && {
          API_URL: "http://127.0.0.1:" + servers[id].api.port,
          PUBLISHABLE_KEY: servers[id].api.publishable,
          SECRET_KEY: servers[id].api.secret,
        }),
      }),
    )
  process.exit(0)
}

const label = args.find((arg) => arg.startsWith("label="))?.split("=").at(-1)
const idOf = (project) => "id-" + project
if (args[0] === "ps") {
  const up = Object.entries(servers).filter(([name, one]) => one.running && (label === undefined || name === label))
  const names = args[args.indexOf("--format") + 1] === "{{.Names}}"
  for (const [name, one] of up)
    if (args[1] === "-aq") console.log(idOf(name))
    else {
      console.log(`supabase_${one.lost ? "kong" : "db"}_${name}` + (names ? "" : `|0.0.0.0:${one.port}->5432/tcp`))
      if (one.api) console.log(`supabase_kong_${name}` + (names ? "" : `|0.0.0.0:${one.api.port}->8000/tcp`))
    }
}
if (args[0] === "volume" && args[1] === "ls" && servers[label]) console.log(idOf(label))
if (args[0] === "volume" && args[1] === "rm") {
  delete servers[args[2].slice("id-".length)]
  save()
}
if (args[0] === "rm") {
  servers[args[2].slice("id-".length)].running = false
  save()
}
if (args[0] === "create-role") {
  for (const server of Object.values(servers)) server.roles[args[1]] = args[2]
  save()
}
if (args[0] === "info") console.log("4")
if (args[0] === "update" && !args.includes("--restart=no"))
  appendFileSync(join(dirname(file), "limits"), args.slice(1).join(" ") + "\n")
const size = said("size")[0]
if (args[0] === "exec") {
  if (servers[args[2].slice("supabase_db_".length)].lost) fail("container is not running")
  const { roles } = servers[args[2].slice("supabase_db_".length)]
  const said = readFileSync(0, "utf8")
  if (args[3] === "du" && size === "fails") fail("du: cannot read directory")
  else if (args[3] === "du" && size === "hangs") {
    rmdirSync(lock)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  } else if (args[3] === "du") {
    console.log("46080\t/var/lib/postgresql/data")
  } else if (args[3] === "sh") {
    const role = args.at(-1)
    if (roles[role] !== said.trim()) fail(`password authentication failed for user "${role}"`)
    console.log(role)
  } else if (said.includes("pg_stat_activity")) {
    // For how long the client that is at work has said nothing, or nothing when none is.
    appendFileSync(join(dirname(file), "looks"), "look\n")
    const answer = existsSync(join(dirname(file), "work")) ? readFileSync(join(dirname(file), "work"), "utf8") : ""
    if (answer === "fails") fail("the database does not answer")
    console.log(answer)
  } else if (said.includes("pg_roles")) {
    console.log(Object.keys(roles).filter((role) => said.includes(`'${role}'`)).join("\n"))
  } else {
    for (const [, role, password] of said.matchAll(/ALTER ROLE "(\w+)" LOGIN PASSWORD '(\w+)'/g)) {
      if (!(role in roles)) fail(`role "${role}" does not exist`)
      roles[role] = password
    }
    save()
  }
}
