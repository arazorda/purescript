import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { compileImport } from "./checker.ts"

const demo = join(import.meta.dirname, "demo")
const output = join(demo, "output", "Example")

// Stand-in for the signature that purs will supply from Example.purs.
const js = compileImport(output, {
  specifier: "nanoid", name: "nanoid", args: ["Int"], result: "String"
})
writeFileSync(join(demo, "src", "Example.js"), js)
execFileSync("spago", ["build", "--strict"], { cwd: demo, stdio: "inherit" })

const { makeId } = await import(pathToFileURL(join(output, "index.js")).href)
assert.equal(typeof makeId, "function")
const id = makeId()
assert.match(id, /^[A-Za-z0-9_-]{10}$/)
console.log(`Example.makeId returned ${id}`)
