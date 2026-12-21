// Run with the fork's purs, like native.test.mjs. Lazy imports need no worker.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { dependencies } from "./dependencies.ts"

const heavy = `module Heavy where
import Prelude
newtype Box a = Box a
newtype Id = Id Int
data Shape = Circle Int | Square Int
instance Show Shape where
  show _ = "shape"
area :: Shape -> Int
area (Circle r) = r
area (Square a) = a * a
square :: Int -> Shape
square = Square
wrap :: forall a. a -> Box a
wrap = Box
describe :: forall a. Show a => a -> String
describe = show
next' :: Int -> Int
next' = (_ + 1)
unId :: Id -> Int
unId (Id n) = n
`
const header = `module Main where
import Effect (Effect)
import JS.Npm (Promise)
import lazy Heavy as Heavy
`

function workspace(t) {
  const cwd = mkdtempSync(join(import.meta.dirname, "native-test-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, "Heavy.purs"), heavy)
  function compile(main) {
    writeFileSync(join(cwd, "Main.purs"), main)
    const { stdout, stderr } = spawnSync(process.env.PURS || "purs", ["compile", "--json-errors", "--codegen", "js,docs,corefn", "*.purs",
      join(import.meta.dirname, "support/JS/Npm.purs"), ...dependencies], { cwd, encoding: "utf8" })
    assert.ok(stdout.trim(), stderr)
    const { errors, warnings } = JSON.parse(stdout)
    const own = warnings.filter(({ filename }) => filename.endsWith("Main.purs"))
    return [...errors, ...own].map(({ errorCode, message, position }) => ({ code: errorCode, message, line: position?.startLine }))
  }
  return { compile, path: (...parts) => join(cwd, "output", ...parts) }
}

test("loads values on demand with their types and no static import", async t => {
  const { compile, path } = workspace(t)
  assert.deepEqual(compile(header + `
area :: Effect (Promise (Heavy.Shape -> Int))
area = Heavy.area
square :: Effect (Promise (Int -> Heavy.Shape))
square = Heavy.square
wrap :: Effect (Promise (Int -> _))
wrap = Heavy.wrap
`).filter(({ code }) => code !== "WildcardInferredType"), [])
  assert.doesNotMatch(readFileSync(path("Main", "index.js"), "utf8"), /Heavy\/index/)
  const main = await import(pathToFileURL(path("Main", "index.js")).href)
  assert.deepEqual(Object.keys(main), ["area", "square", "wrap"])
  assert.equal((await main.area())((await main.square())(3)), 9)
})

test("reports a renamed value, a changed type and unsupported values at their use", t => {
  const { compile } = workspace(t)
  const failure = use => compile(header + `load :: Effect (Promise (Int -> Int))\nload = ${use}\n`).map(({ code, line }) => [code, line])
  assert.deepEqual(failure("Heavy.missing"), [["UnknownImport", 6]])
  assert.deepEqual(failure("Heavy.square"), [["TypesDoNotUnify", 6]])
  assert.deepEqual(failure("Heavy.describe"), [["UnsupportedLazyImport", 6]])
  assert.deepEqual(failure("Heavy.next'"), [["UnsupportedLazyImport", 6]])
})

test("warns when constructors or instances load the module anyway", t => {
  const { compile } = workspace(t)
  const warnings = body => compile(header + body).map(({ code, line }) => [code, line])
  const square = "square :: Effect (Promise (Int -> Heavy.Shape))\nsquare = Heavy.square\n"
  assert.deepEqual(warnings("import Prelude (show)\n" + square + "text :: Heavy.Shape -> String\ntext = show\n"), [["LazyImportNotSplit", 4]])
  assert.deepEqual(warnings(square + "match :: Heavy.Shape -> Int\nmatch (Heavy.Circle r) = r\nmatch _ = 0\n"), [["LazyImportNotSplit", 4]])
  assert.deepEqual(warnings(square + "id' :: Int -> Heavy.Id\nid' n = Heavy.Id n\n"), [])
})
