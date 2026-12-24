#!/usr/bin/env node
// Answers as docker and as the Supabase CLI for the driver, keeping each project's port and each role's password.
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

const file = join(dirname(process.argv[1]), "servers.json")
const servers = JSON.parse(readFileSync(file, "utf8"))
const save = () => writeFileSync(file, JSON.stringify(servers))
const args = process.argv.slice(2)
const fail = (why) => {
  process.stderr.write(why + "\n")
  process.exit(1)
}

if (basename(process.argv[1]) === "supabase") {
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
    servers[id] ??= { port: /\[db\]\nport=(\d+)/.exec(config)[1], roles }
    servers[id].running = true
    save()
  }
  if (args[0] === "stop") {
    servers[id].running = false
    save()
  }
  if (args[0] === "status")
    console.log(JSON.stringify({ DB_URL: `postgresql://postgres:postgres@127.0.0.1:${servers[id].port}/postgres` }))
  process.exit(0)
}

const label = args.find((arg) => arg.startsWith("label="))?.split("=").at(-1)
if (args[0] === "ps" && servers[label])
  console.log(args[1] === "-aq" ? "id-" + label : `supabase_db_${label}|0.0.0.0:${servers[label].port}->5432/tcp`)
if (args[0] === "rm") {
  delete servers[args[2].slice("id-".length)]
  save()
}
if (args[0] === "create-role") {
  for (const server of Object.values(servers)) server.roles[args[1]] = args[2]
  save()
}
if (args[0] === "exec") {
  const { roles } = servers[args[2].slice("supabase_db_".length)]
  const said = readFileSync(0, "utf8")
  if (args[3] === "sh") {
    const role = args.at(-1)
    if (roles[role] !== said.trim()) fail(`password authentication failed for user "${role}"`)
    console.log(role)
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
