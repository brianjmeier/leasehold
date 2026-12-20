import assert from "node:assert/strict"
import { test } from "node:test"
import { recipeOf, linesFor, NO_RECIPE } from "../src/drivers/supabase/checkout.ts"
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
