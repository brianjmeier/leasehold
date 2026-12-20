// Node runs TypeScript from a checkout but skips type stripping in node_modules.
// For a Git-installed CLI, load only this package's own TypeScript as ESM.
import { readFileSync } from "node:fs"
import { registerHooks, stripTypeScriptTypes } from "node:module"

const root = new URL("../src/", import.meta.url).href
if (root.includes("/node_modules/")) {
  registerHooks({
    load(url, context, next) {
      if (!url.startsWith(root) || !url.endsWith(".ts")) return next(url, context)
      const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { sourceUrl: url })
      return { format: "module", shortCircuit: true, source }
    },
  })
}
// A supervised installation can ship only the stdio worker and policy modules.
if (process.argv.length === 4 && process.argv[2] === "mcp" && process.argv[3] === "--supervised") {
  const home = process.env.LEASEHOLD_HOME
  if (!home) throw new Error("A supervisor must provide a private LEASEHOLD_HOME")
  const { runWorker } = await import("../src/supervised/worker.ts")
  await runWorker(home)
} else {
  await import("../src/cli.ts")
}
