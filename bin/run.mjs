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
await import("../src/cli.ts")
