import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { dependencies } from "./dependencies.ts"
import { checkBatch } from "./checker.ts"
import { NpmProject } from "./project.ts"

const demo = join(import.meta.dirname, "demo")
const output = join(demo, "output", "Example")

// Stand-in for the signature that purs will supply from Example.purs.
const result = checkBatch(output, { imports: [
  { specifier: "nanoid", name: "nanoid", args: ["Int"], result: "String" },
] }, new NpmProject())
if ("errors" in result) throw new Error(result.errors.map(e => e.message).join("\n"))
writeFileSync(join(demo, "src", "Example.js"), result.js)
execFileSync("purs", ["compile", "src/Example.purs", ...dependencies],
  { cwd: demo, stdio: "inherit" })

const { makeId } = await import(pathToFileURL(join(output, "index.js")).href)
assert.equal(typeof makeId, "function")
const id = makeId()
assert.match(id, /^[A-Za-z0-9_-]{10}$/)
console.log(`Example.makeId returned ${id}`)
