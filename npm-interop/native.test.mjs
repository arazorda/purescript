// Run with the fork's purs on PATH. Spago supplies Effect and Prelude sources.
// Every compile uses its own test directory below npm-interop, so both Node
// and the checker can resolve the installed packages without a global package.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

const root = import.meta.dirname
const demo = join(root, "demo")
const worker = join(root, "worker.ts")
const purs = process.env.PURS || "purs"
const help = execFileSync(purs, ["compile", "--help"], { encoding: "utf8" })
assert.ok(help.includes("--npm-worker"), "Run with the npm-interop build of purs")
execFileSync("spago", ["fetch", "--quiet"], { cwd: demo })
const deps = execFileSync("spago", ["sources", "--quiet"], { cwd: demo, encoding: "utf8" })
  .trim().split(/\r?\n/).filter(path => path.startsWith(".spago/")).map(path => resolve(demo, path))

function workspace(t) {
  const cwd = mkdtempSync(join(root, "native-test-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const write = (path, contents) => writeFileSync(join(cwd, path), contents)
  const compile = (sources, enable = true, flags = []) => {
    const files = Array.isArray(sources) ? sources : [sources]
    const options = enable ? ["--npm-worker", worker] : []
    const run = spawnSync(purs, ["compile", "--json-errors", ...options, ...flags, ...files, ...deps],
      { cwd, encoding: "utf8" })
    if (run.error) throw run.error
    assert.ok(run.stdout.trim(), run.stderr)
    const { errors, warnings } = JSON.parse(run.stdout)
    if (!errors.length) {
      assert.deepEqual(warnings.filter(w => w.errorCode === "UnusedImport"), [])
    }
    assert.equal(run.status, errors.length ? 1 : 0, run.stderr)
    return errors
  }
  const load = name => import(pathToFileURL(join(cwd, "output", name, "index.js")).href)
  return { cwd, write, compile, load }
}

test("a private npm import compiles without a JS companion and requires opt-in on every build", async t => {
  const { compile, load } = workspace(t)
  const source = join(root, "native", "Example.purs")
  assert.deepEqual(compile(source), [])
  const { makeId } = await load("Example")
  assert.match(makeId(), /^[A-Za-z0-9_-]{10}$/)
  const [error] = compile(source, false)
  assert.equal(error.errorCode, "NpmImportError")
  assert.match(error.message, /--npm-worker/)
  assert.equal(error.position.startLine, 5)
})

test("only changing an installed declaration fails the next incremental build at the right import", t => {
  const { cwd, write, compile } = workspace(t)
  mkdirSync(join(cwd, "node_modules", "fixture"), { recursive: true })
  write("node_modules/fixture/package.json", JSON.stringify({
    name: "fixture", type: "module", types: "./index.d.ts", main: "./index.js"
  }))
  const types = "node_modules/fixture/index.d.ts"
  write(types, "export function read(id: number): string")
  write("Upgrade.purs", `module Upgrade where
import Effect (Effect)
foreign import nanoid from "nanoid" :: Int -> Effect String
foreign import read from "fixture" :: Int -> Effect String
`)
  assert.deepEqual(compile("Upgrade.purs"), [])
  write(types, "export function read(id: number): string | undefined")
  const [error] = compile("Upgrade.purs")
  assert.equal(error.errorCode, "NpmImportError")
  assert.equal(error.position.startLine, 4)
  assert.match(error.message, /undefined/)
})

test("handwritten and generated exports coexist and execute", async t => {
  const { write, compile, load } = workspace(t)
  write("Mixed.purs", `module Mixed where
import Effect (Effect)
import npm "nanoid" as Id
foreign import nanoid from "nanoid" :: Int -> Effect String
foreign import original :: String
fresh :: Effect String
fresh = Id.nanoid()
`)
  write("Mixed.js", 'export const original = "ok";')
  assert.deepEqual(compile("Mixed.purs"), [])
  const { original, nanoid, fresh } = await load("Mixed")
  assert.equal(original, "ok")
  assert.equal(nanoid(6)().length, 6)
  assert.equal(fresh().length, 21)
})

test("ordinary foreign imports still compile without a worker", async t => {
  const { write, compile, load } = workspace(t)
  write("Plain.purs", "module Plain where\nforeign import from :: String\n")
  write("Plain.js", 'export const from = "plain";')
  assert.deepEqual(compile("Plain.purs", false), [])
  assert.equal((await load("Plain")).from, "plain")
})

test("wrong arguments and return types are reported on their individual declarations", t => {
  const { write, compile } = workspace(t)
  write("Invalid.purs", `module Invalid where
import Effect (Effect)
foreign import nanoid from "nanoid" :: String -> Effect String
foreign import customAlphabet from "nanoid" :: String -> Effect String
`)
  const errors = compile("Invalid.purs")
  assert.deepEqual(errors.map(e => e.errorCode), ["NpmImportError", "NpmImportError"])
  assert.deepEqual(errors.map(e => e.position.startLine).sort(), [3, 4])
})

test("rejects a PureScript Int result before executing JavaScript", t => {
  const { write, compile } = workspace(t)
  write("Narrow.purs", `module Narrow where
import Effect (Effect)
foreign import nanoid from "nanoid" :: Int -> Effect Int
`)
  const [error] = compile("Narrow.purs")
  assert.equal(error.errorCode, "NpmImportError")
  assert.match(error.message, /Int/)
})

test("a generated import cannot satisfy a missing handwritten foreign definition", t => {
  const { write, compile } = workspace(t)
  write("Missing.purs", `module Missing where
import Effect (Effect)
foreign import nanoid from "nanoid" :: Int -> Effect String
foreign import original :: String
`)
  const [error] = compile("Missing.purs")
  assert.equal(error.errorCode, "MissingFFIModule")
})

const support = join(root, "support", "JS", "Npm.purs")

test("literal options select marked overloads and a runtime flag preserves both results", async t => {
  const { compile, load } = workspace(t)
  const source = [join(root, "native", "Direct.purs"), support]
  assert.deepEqual(compile(source), [])
  const direct = await load("Direct")
  assert.deepEqual(Object.keys(direct), ["render", "renderAsync", "renderDefault", "renderWith"])
  assert.equal(direct.render("# Hello")(), "<h1>Hello</h1>\n")
  const asyncResult = direct.renderAsync("a\nb")()
  assert.ok(asyncResult instanceof Promise)
  assert.equal(await asyncResult, "<p>a<br>b</p>\n")
  assert.equal(direct.renderWith(false)("ok")(), "<p>ok</p>\n")
  assert.ok(direct.renderWith(true)("ok")() instanceof Promise)
  assert.equal(direct.renderDefault("ok")(), "<p>ok</p>\n")
  assert.match(compile(source, false)[0].message, /--npm-worker/)
})

test("unannotated results flow through externs and the adapters stay private", async t => {
  const { cwd, write, compile, load } = workspace(t)
  write("Inferred.purs", `module Inferred where
import Effect (Effect)
import JS.Npm (JSUnion, Promise)
import npm "marked" as Marked
sync = Marked.parse("hello", { async: false })
later = Marked.parse("later", { async: true })
both = Marked.parse("both", {})
`)
  write("Consumer.purs", `module Consumer where
import Effect (Effect)
import JS.Npm (JSUnion, Promise)
import Inferred as I
sync :: Effect String
sync = I.sync
later :: Effect (Promise String)
later = I.later
both :: Effect (JSUnion String (Promise String))
both = I.both
`)
  assert.deepEqual(compile(["Consumer.purs", "Inferred.purs", support], true, ["--codegen", "js,docs"]), [])
  const docs = readFileSync(join(cwd, "output", "Inferred", "docs.json"), "utf8")
  assert.doesNotMatch(docs, /\$npmCall/)
  assert.deepEqual(Object.keys(await load("Inferred")), ["both", "later", "sync"])
  assert.equal(await (await load("Consumer")).later(), "<p>later</p>\n")
})

test("a result annotation cannot force the synchronous overload", t => {
  const { write, compile } = workspace(t)
  write("Narrow.purs", `module Narrow where
import Effect (Effect)
import JS.Npm (JSUnion, Promise)
import npm "marked" as Marked
render :: Boolean -> Effect String
render flag = Marked.parse("ok", { async: flag })
`)
  const [error] = compile(["Narrow.purs", support])
  assert.equal(error.errorCode, "TypesDoNotUnify")
  assert.match(error.message, /JSUnion/)
  assert.match(error.message, /Marked\.parse/)
  assert.doesNotMatch(error.message, /\$npmCall/)
  assert.equal(error.position.startLine, 6)
})

test("wrong arguments, unknown options and missing arguments retain their own call sites", t => {
  const { write, compile } = workspace(t)
  write("Invalid.purs", `module Invalid where
import Effect (Effect)
import npm "marked" as Marked
bad :: Effect String
bad = Marked.parse(42, { async: false })
typo :: Effect String
typo = Marked.parse("ok", { asyncc: false })
empty :: Effect String
empty = Marked.parse()
`)
  const errors = compile("Invalid.purs")
  assert.deepEqual(errors.map(e => [e.position.startLine, e.errorCode]).sort(),
    [[5, "NpmImportError"], [7, "NpmImportError"], [9, "NpmImportError"]])
})

test("unconstrained arguments require a PureScript type", t => {
  const { write, compile } = workspace(t)
  write("Ambiguous.purs", `module Ambiguous where
import Effect (Effect)
import npm "marked" as Marked
render x = Marked.parse(x, { async: false })
`)
  const [error] = compile("Ambiguous.purs")
  assert.equal(error.errorCode, "NpmImportError")
  assert.match(error.message, /annotat|signature/i)
  assert.equal(error.position.startLine, 4)
})

test("a direct call is re-inferred after only the installed types change", async t => {
  const { cwd, write, compile, load } = workspace(t)
  mkdirSync(join(cwd, "node_modules", "counter"), { recursive: true })
  write("node_modules/counter/package.json", JSON.stringify({
    name: "counter", type: "module", types: "./index.d.ts", main: "./index.js"
  }))
  const types = "node_modules/counter/index.d.ts"
  write(types, "export function next(): number")
  write("node_modules/counter/index.js", "let count = 0; export const next = () => ++count")
  write("Counter.purs", `module Counter where
import Effect (Effect)
import npm "counter" as C
next :: Effect Number
next = C.next()
`)
  assert.deepEqual(compile("Counter.purs"), [])
  const { next } = await load("Counter")
  assert.equal(next(), 1)
  assert.equal(next(), 2)
  write(types, "export function next(): boolean")
  const [error] = compile("Counter.purs")
  assert.equal(error.errorCode, "TypesDoNotUnify")
  assert.equal(error.position.startLine, 5)
})

test("npm aliases coexist with ordinary qualified calls and local names", async t => {
  const { write, compile, load } = workspace(t)
  write("Qualified.purs", `module Qualified (makeId) where
import Effect (Effect)
import Prelude as P
import npm "nanoid" as Id
makeId :: Int -> Effect String
makeId npm = P.identity Id.nanoid(P.identity(npm))
`)
  assert.deepEqual(compile("Qualified.purs"), [])
  assert.equal((await load("Qualified")).makeId(7)().length, 7)
})

test("duplicate module aliases produce an error at the npm import", t => {
  const { write, compile } = workspace(t)
  write("Duplicate.purs", `module Duplicate where
import Prelude as P
import npm "nanoid" as P
x = P.nanoid(1)
`)
  const [error] = compile("Duplicate.purs")
  assert.equal(error.errorCode, "NpmImportError")
  assert.match(error.message, /Duplicate namespace P/)
  assert.equal(error.position.startLine, 3)
})

test("mixed batches attach errors to the declaration and call independently", t => {
  const { write, compile } = workspace(t)
  write("MixedErrors.purs", `module MixedErrors where
import Effect (Effect)
import npm "marked" as Marked
foreign import nanoid from "nanoid" :: String -> Effect String
bad = Marked.parse("hello", { typo: true })
`)
  const errors = compile("MixedErrors.purs")
  assert.deepEqual(errors.map(e => [e.position.startLine, e.errorCode]).sort(),
    [[4, "NpmImportError"], [5, "NpmImportError"]])
  assert.match(errors.find(e => e.position.startLine === 4).message, /nanoid/)
  assert.match(errors.find(e => e.position.startLine === 5).message, /parse/)
})

test("a missing support type points to the import needed at the call site", t => {
  const { write, compile } = workspace(t)
  write("MissingTypes.purs", `module MissingTypes where
import Effect (Effect)
import npm "marked" as Marked
render = Marked.parse("ok", { async: true })
`)
  const [error] = compile("MissingTypes.purs")
  assert.equal(error.errorCode, "NpmImportError")
  assert.equal(error.position.startLine, 4)
  assert.match(error.message, /import JS\.Npm/)
})

test("closed record variables and calls in do notation preserve runtime values", async t => {
  const { compile, write, load } = workspace(t)
  write("Options.purs", `module Options where
import Prelude (bind)
import Effect (Effect)
import JS.Npm (JSUnion, Promise)
import npm "marked" as Marked

render :: { async :: Boolean } -> Effect (JSUnion String (Promise String))
render opts = do
  input <- Marked.parse("ok", { async: false })
  Marked.parse(input, opts)
`)
  assert.deepEqual(compile(["Options.purs", support]), [])
  const { render } = await load("Options")
  assert.equal(render({ async: false })(), "<p>ok</p>\n")
  const promise = render({ async: true })()
  assert.ok(promise instanceof Promise)
  assert.equal(await promise, "<p>ok</p>\n")
})

test("Zod schemas stay local and parse into real PureScript records", async t => {
  const { cwd, write, compile, load } = workspace(t)
  const schema = join(root, "native", "Schema.purs")
  write("Names.purs", `module Names where
import Prelude (bind, pure)
import Effect (Effect)
import Schema (validate)
readName :: String -> Effect String
readName name = do
  person <- validate { name }
  pure person.name
`)
  assert.deepEqual(compile([schema, "Names.purs"], true, ["--codegen", "js,docs"]), [])
  const { validate, validateBound } = await load("Schema")
  assert.deepEqual(validate({ name: "Ada" })(), { name: "Ada" })
  const bad = validate({ name: false })
  assert.throws(bad, /string/i)
  assert.deepEqual(validateBound({ name: "Grace", active: true })(), { name: "Grace", active: true })
  assert.equal((await load("Names")).readName("Lin")(), "Lin")
  assert.doesNotMatch(readFileSync(join(cwd, "output", "Schema", "docs.json"), "utf8"), /\$NpmRef|\$npmCall/)
})

test("Zod output is inferred even without a result annotation", async t => {
  const { write, compile, load } = workspace(t)
  write("InferredSchema.purs", `module InferredSchema where
import Prelude (bind)
import Effect (Effect)
import npm "zod" as Zod
parse input = do
  schema <- Zod.object({ name: Zod.string(), count: Zod.number() })
  schema.parse((input :: { name :: String, count :: Number }))
`)
  write("UseSchema.purs", `module UseSchema where
import Effect (Effect)
import InferredSchema as S
example :: Effect { name :: String, count :: Number }
example = S.parse { name: "Ada", count: 2.5 }
`)
  assert.deepEqual(compile(["InferredSchema.purs", "UseSchema.purs"]), [])
  assert.deepEqual((await load("UseSchema")).example(), { name: "Ada", count: 2.5 })
  write("UseSchema.purs", `module UseSchema where
import Effect (Effect)
import InferredSchema as S
bad :: Effect { name :: Boolean, count :: Number }
bad = S.parse { name: "Ada", count: 2.5 }
`)
  const [error] = compile(["InferredSchema.purs", "UseSchema.purs"])
  assert.equal(error.errorCode, "TypesDoNotUnify")
})

function statefulPackage({ cwd, write }) {
  mkdirSync(join(cwd, "node_modules", "stateful"), { recursive: true })
  write("node_modules/stateful/package.json", JSON.stringify({
    name: "stateful", type: "module", types: "./index.d.ts", main: "./index.js"
  }))
  write("node_modules/stateful/index.d.ts", `
    declare class Counter {
      add(x: number, y: number): number
      peek(): number
      label(text: string): string
    }
    export function create(start: number): Counter
    export function read(counter: Counter): number
    export function calls(): number
    export function profile(): { details: { name: string } }
    export function mutate(profile: { details: { name: string } }): string
    export function sequence(values: { last: Counter, first: Counter }): string
  `)
  write("node_modules/stateful/index.js", `
    let builds = 0
    class Counter {
      constructor(n) { this.n = n; builds++ }
      add(x, y) { this.n += x + y; return this.n }
      peek() { return this.n }
      label(text) { return text + this.n }
    }
    export const create = start => new Counter(start)
    export const read = counter => counter.peek()
    export const calls = () => builds
    export const profile = () => ({ details: { name: "original" }, secret: 42 })
    export const mutate = value => { value.details.name = "changed"; return value.details.name }
    export const sequence = ({ last, first }) => last.peek() + "," + first.peek()
  `)
}

test("references preserve this, bind once, and never evaluate during module loading", async t => {
  const ws = workspace(t)
  statefulPackage(ws)
  ws.write("Stateful.purs", `module Stateful where
import Effect (Effect)
import Prelude (bind)
import npm "stateful" as Lib
calls :: Effect Number
calls = Lib.calls()
run :: Number -> Effect String
run start = do
  counter <- Lib.create(start)
  _ <- counter.add(2, 3)
  counter.label("value=")
peek :: Effect Number
peek = do
  counter <- Lib.create(7)
  counter.peek()
read :: Effect Number
read = do
  counter <- Lib.create(8)
  Lib.read(counter)
nested :: Effect Number
nested = Lib.read(Lib.create(9))
`)
  assert.deepEqual(ws.compile("Stateful.purs"), [])
  const api = await ws.load("Stateful")
  const run = api.run(10)
  assert.equal(api.calls(), 0)
  assert.equal(run(), "value=15")
  assert.equal(api.calls(), 1)
  assert.equal(run(), "value=15")
  assert.equal(api.peek(), 7)
  assert.equal(api.read(), 8)
  assert.equal(api.nested(), 9)
  assert.equal(api.calls(), 5)
})

test("ordinary record applications survive alongside methods with the same receiver name", async t => {
  const ws = workspace(t)
  statefulPackage(ws)
  ws.write("Shadow.purs", `module Shadow where
import Prelude (bind)
import Effect (Effect)
import npm "stateful" as Lib
plain :: { label :: String -> String } -> String
plain schema = schema.label("ordinary")
method :: Effect String
method = do
  schema <- Lib.create(7)
  schema.label("value=")
`)
  assert.deepEqual(ws.compile("Shadow.purs"), [])
  const api = await ws.load("Shadow")
  assert.equal(api.plain({ label: s => s.toUpperCase() }), "ORDINARY")
  assert.equal(api.method(), "value=7")
})

test("a method mismatch points to the method, even with multiple dependent calls", t => {
  const ws = workspace(t)
  statefulPackage(ws)
  for (const call of ["counter.label(1)", "counter.missing()"]) {
    ws.write("BadMethod.purs", `module BadMethod where
import Prelude (bind)
import Effect (Effect)
import npm "stateful" as Lib
bad :: Effect String
bad = do
  counter <- Lib.create(0)
  ${call}
`)
    const [error] = ws.compile("BadMethod.purs")
    assert.equal(error.errorCode, "NpmImportError")
    assert.equal(error.position.startLine, 8)
    assert.match(error.message, /label|missing|TS23/)
  }
})

test("an opaque class cannot escape in an exported type", t => {
  const ws = workspace(t)
  statefulPackage(ws)
  ws.write("Leak.purs", `module Leak where
import Effect (Effect)
import npm "stateful" as Lib
leak = Lib.create(1)
`)
  const [error] = ws.compile("Leak.purs")
  assert.equal(error.errorCode, "NpmImportError")
  assert.match(error.message, /opaque|module.local/i)
  assert.doesNotMatch(error.message, /\$NpmRef/)
})

test("nested effects run once each in source order, even for unsorted keys", async t => {
  const ws = workspace(t)
  statefulPackage(ws)
  ws.write("Ordered.purs", `module Ordered where
import Effect (Effect)
import npm "stateful" as Lib
ordered :: Effect String
ordered = Lib.sequence({ last: Lib.create(Lib.calls()), first: Lib.create(Lib.calls()) })
`)
  assert.deepEqual(ws.compile("Ordered.purs"), [])
  const { ordered } = await ws.load("Ordered")
  assert.equal(ordered(), "0,1")
  assert.equal(ordered(), "2,3")
})

test("passing an inferred record back to npm keeps PureScript data immutable", async t => {
  const ws = workspace(t)
  statefulPackage(ws)
  ws.write("Copy.purs", `module Copy where
import Prelude (bind, pure)
import Effect (Effect)
import npm "stateful" as Lib
check :: Effect { details :: { name :: String } }
check = do
  person <- Lib.profile()
  _ <- Lib.mutate(person)
  pure person
`)
  assert.deepEqual(ws.compile("Copy.purs"), [])
  const { check } = await ws.load("Copy")
  assert.deepEqual(check(), { details: { name: "original" } })
})
