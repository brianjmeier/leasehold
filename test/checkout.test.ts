import assert from "node:assert/strict"
import { test } from "node:test"
import { recipeOf, recipeRefuses, linesFor, NO_RECIPE } from "../src/drivers/supabase/checkout.ts"
test("checkout values use the verified login and preserve deliberately empty mappings", () => {
  const recipe = recipeOf({ ...NO_RECIPE, env: { SERVICE: "{dbUrl}", PORT: "{dbPort}", EMPTY: "" } }, "db")
  const dbUrl = "postgres://postgres:service@localhost:35122/postgres"
  assert.deepEqual(linesFor(recipe.env, { needs: "db", dbUrl }), [
    { name: "SERVICE", value: dbUrl },
    { name: "PORT", value: "35122" },
    { name: "EMPTY", value: "" },
  ])
  assert.throws(() =>
    recipeOf({ ...NO_RECIPE, env: { APP: "postgres://app_user:static@localhost:{dbPort}/postgres" } }, "db"),
  )
  assert.throws(() => recipeOf({ ...NO_RECIPE, envFile: "../other" }, "db"))
  assert.throws(() => recipeOf({ ...NO_RECIPE, seed: ["seed"], seedNeeds: "full" }, "auth"))
})
test("the fields of a recipe that are wrong say what to write instead", () => {
  const refused = (fields: object) => {
    try {
      recipeOf({ ...NO_RECIPE, ...fields }, "db")
    } catch (error) {
      return (error as Error).message
    }
    return null
  }
  const role = (name: string) => ({ env: { URL: `{dbUrl:${name}}` } })
  assert.equal(refused(role("app_user")), null)
  assert.equal(refused({ env: { PORT: "{dbPort}", URL: "{dbUrl:app_user}" } }), null)
  assert.match(
    refused({ env: { APP: "postgres://app_user:static@localhost:{dbPort}/postgres" } })!,
    /env\.APP .*\{dbUrl:app_user\}/,
  )
  assert.match(refused(role("postgres"))!, /\{dbUrl\} is that login/)
  for (const own of ["authenticator", "service_role", "supabase_auth_admin", "pg_monitor"])
    assert.match(refused(role(own))!, /belongs to Supabase or PostgreSQL/)
  assert.match(refused(role("app'user"))!, /no mark/)
  assert.match(refused({ otherEnvFiles: { "../.env": {} } })!, /otherEnvFiles/)
  assert.match(refused({ otherEnvFiles: { "": {} } })!, /otherEnvFiles/)
  assert.match(refused({ otherEnvFiles: { "web/.env": { "1BAD": "x" } } })!, /otherEnvFiles.*web\/\.env.*1BAD/)
  for (const path of [".", "web/", "web/.."])
    assert.match(refused({ otherEnvFiles: { [path]: {} } })!, /^otherEnvFiles is an object/)
  for (const path of ["./.env", ".ENV"])
    assert.match(refused({ envFile: ".env", otherEnvFiles: { [path]: {} } })!, /more than once/)
})
test("the first wrong field is named with what it accepts", () => {
  const recipe = {
    envFile: ".env",
    env: { DATABASE_URL: "{dbUrl}" },
    seed: ["npm", "run", "db:seed"],
    seedNeeds: "auth",
    seedRequires: "node_modules",
  }
  const { seedRequires: _, ...missing } = recipe
  assert.deepEqual([recipeRefuses(NO_RECIPE), recipeRefuses(recipe)], [null, null])
  assert.equal(recipeRefuses({ ...recipe, envFile: "", seed: [] }), null)
  for (const [value, said] of [
    ["a .env", /^databases\.checkout is an object with the fields envFile, env, otherEnvFiles, seed/],
    [missing, /^seedRequires is missing: seedRequires is a path/],
    [{ ...recipe, envFile: "/etc/env" }, /^envFile is a path/],
    [{ ...recipe, env: ["DATABASE_URL"] }, /^env is an object/],
    [{ ...recipe, env: { "BAD-NAME": "x" } }, /^env names "BAD-NAME", which is not a name/],
    [{ ...recipe, env: { URL: "{dbHost}" } }, /^env\.URL holds \{dbHost\}, which is no mark: the marks are \{dbUrl\}/],
    [{ ...recipe, env: { URL: "{dbUrl}\nEVIL=1" } }, /^env\.URL holds a line break/],
    [{ ...recipe, env: { PORT: 5432 } }, /^env\.PORT is not text/],
    [{ ...recipe, env: { PORT: "{dbPort}" } }, /^env\.PORT must use \{dbUrl\}/],
    [{ ...recipe, seed: "npm run db:seed" }, /^seed is a list/],
    [{ ...recipe, seed: ["npm", ""] }, /^seed is a list/],
    [{ ...recipe, seedNeeds: "everything" }, /^seedNeeds is one of/],
    [{ ...recipe, seedRequires: "/abs/node_modules" }, /^seedRequires is a path/],
    [{ ...recipe, seedRequire: "node_modules" }, /^seedRequire is no field of databases\.checkout/],
  ] as const)
    assert.match(recipeRefuses(value)!, said)
})
