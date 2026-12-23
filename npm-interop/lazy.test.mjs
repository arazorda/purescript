// Run with the fork's purs, like native.test.mjs. Lazy imports need no worker.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
const promiseModule = `module Control.Promise where
foreign import data Promise :: Type -> Type
type role Promise representational
`
const header = `module Main where
import Control.Promise (Promise)
import Effect (Effect)
import lazy Heavy as Heavy
`

function workspace(t) {
  const cwd = mkdtempSync(join(import.meta.dirname, "native-test-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, "Heavy.purs"), heavy)
  writeFileSync(join(cwd, "Control.Promise.purs"), promiseModule)
  function compile(main, codegen = "js,docs,corefn") {
    writeFileSync(join(cwd, "Main.purs"), main)
    const { stdout, stderr } = spawnSync(process.env.PURS || "purs", ["compile", "--json-errors", "--codegen", codegen, "*.purs",
      ...dependencies], { cwd, encoding: "utf8" })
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

test("lazy imports need no boilerplate Effect/Promise imports and emit foreign.js under --codegen corefn", async t => {
  const { compile, path } = workspace(t)
  const minimal = `module Main where
import lazy Heavy as Heavy
area = Heavy.area
`
  assert.deepEqual(compile(minimal, "corefn").filter(({ code }) => code !== "MissingTypeDeclaration"), [])
  assert.equal(existsSync(path("Main", "foreign.js")), true)
  assert.match(readFileSync(path("Main", "foreign.js"), "utf8"), /import\("\.\.\/Heavy\/index\.js"\)/)
  assert.deepEqual(compile(minimal, "js").filter(({ code }) => code !== "MissingTypeDeclaration"), [])
  const main = await import(pathToFileURL(path("Main", "index.js")).href)
  assert.equal(typeof (await main.area()), "function")
})
