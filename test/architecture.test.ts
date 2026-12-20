import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const src = fileURLToPath(new URL("../src", import.meta.url))
const allowed: Record<string, string[]> = {
  core: [],
  contracts: [],
  system: ["node"],
  mcp: ["node", "contracts", "version.ts"],
  tend: ["node", "contracts", "system"],
  supervised: ["node", "contracts", "core", "mcp", "standalone", "system"],
  drivers: ["node", "system", "contracts", "core"],
  standalone: ["node", "drivers", "contracts", "core", "system", "version.ts"],
  "version.ts": [],
  "cli.ts": ["node", "contracts", "mcp", "standalone", "supervised", "tend"],
}

test("embedded code stays pure and the two hosts cannot reach each other", () => {
  for (const path of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!path.endsWith(".ts")) continue
    const layer = path.split("/")[0]!
    const dependencies = allowed[layer]
    assert.ok(dependencies, path)
    const source = readFileSync(join(src, path), "utf8")
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      const target = fileName.startsWith("node:")
        ? "node"
        : fileName.startsWith("leasehold/")
          ? relative(src, fileURLToPath(import.meta.resolve(fileName))).split("/")[0]!
          : fileName.startsWith(".")
            ? relative(src, resolve(src, dirname(path), fileName)).split("/")[0]!
            : fileName
      assert.ok(target === layer || dependencies.includes(target), path + " imports " + fileName)
    }
  }
})

test("all supported subpaths resolve, including those used by embedded hosts", async () => {
  for (const name of ["policy", "managed", "chrome", "client", "config", "engine", "tend-protocol"]) {
    assert.ok(await import("leasehold/" + name))
  }
})
