// Run with the fork's purs on PATH. Spago supplies Effect and Prelude sources.
// Every compile uses its own test directory below npm-interop, so both Node
// and the checker can resolve the installed packages without a global package.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

import { dependencies } from "./dependencies.ts"

const root = import.meta.dirname
const worker = join(root, "worker.ts")
const purs = process.env.PURS || "purs"
const help = execFileSync(purs, ["compile", "--help"], { encoding: "utf8" })
assert.ok(help.includes("--npm-worker"), "Run with the npm-interop build of purs")

function workspace(t) {
  const cwd = mkdtempSync(join(root, "native-test-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const write = (path, contents) => writeFileSync(join(cwd, path), contents)
  const compile = (sources, enable = true, flags = []) => {
    const files = Array.isArray(sources) ? sources : [sources]
    const options = enable ? ["--npm-worker", typeof enable === "string" ? enable : worker] : []
    const run = spawnSync(purs, ["compile", "--json-errors", ...options, ...flags, ...files, ...dependencies],
      { cwd, encoding: "utf8", timeout: 60000 })
    if (run.error) throw run.error
    assert.ok(run.stdout.trim(), run.stderr || run.signal)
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

const promiseModule = `module Control.Promise where
foreign import data Promise :: Type -> Type
type role Promise representational
`

const eitherModule = `module Data.Either where
data Either a b = Left a | Right b
either :: forall a b c. (a -> c) -> (b -> c) -> Either a b -> c
either f _ (Left a) = f a
either _ g (Right b) = g b
`

const maybeModule = `module Data.Maybe where
data Maybe a = Nothing | Just a
maybe :: forall a b. b -> (a -> b) -> Maybe a -> b
maybe b _ Nothing = b
maybe _ f (Just a) = f a
`

test("literal options select marked overloads and a runtime flag tags Either results", async t => {
  const { write, compile, load } = workspace(t)
  write("Control.Promise.purs", promiseModule)
  write("Data.Either.purs", eitherModule)
  write("Match.purs", `module Match where
import Prelude (bind, pure, (<>))
import Data.Either (Either(..))
import Effect (Effect)
import Direct (renderWith, renderDefault)

describeWith :: Boolean -> String -> Effect String
describeWith flag input = do
  res <- renderWith flag input
  pure case res of
    Left html -> "sync:" <> html
    Right _ -> "async"

describeDefault :: String -> Effect String
describeDefault input = do
  res <- renderDefault input
  pure case res of
    Left html -> "sync:" <> html
    Right _ -> "async"
`)
  const source = [join(root, "native", "Direct.purs"), "Match.purs", "Control.Promise.purs", "Data.Either.purs"]
  assert.deepEqual(compile(source), [])
  const direct = await load("Direct")
  const match = await load("Match")
  assert.deepEqual(Object.keys(direct), ["render", "renderAsync", "renderDefault", "renderWith"])
  assert.equal(direct.render("# Hello")(), "<h1>Hello</h1>\n")
  const asyncResult = direct.renderAsync("a\nb")()
  assert.ok(asyncResult instanceof Promise)
  assert.equal(await asyncResult, "<p>a<br>b</p>\n")
  assert.equal(match.describeWith(false)("ok")(), "sync:<p>ok</p>\n")
  assert.equal(match.describeWith(true)("ok")(), "async")
  assert.equal(match.describeDefault("ok")(), "sync:<p>ok</p>\n")
  const asyncEither = direct.renderWith(true)("ok")()
  assert.ok(asyncEither.value0 instanceof Promise)
  assert.equal(await asyncEither.value0, "<p>ok</p>\n")
  assert.match(compile(source, false)[0].message, /--npm-worker/)
})

test("unannotated results flow through externs without boilerplate imports and adapters stay private", async t => {
  const { cwd, write, compile, load } = workspace(t)
  write("Control.Promise.purs", promiseModule)
  write("Data.Either.purs", eitherModule)
  write("Inferred.purs", `module Inferred where
import npm "marked" as Marked
sync = Marked.parse("hello", { async: false })
later = Marked.parse("later", { async: true })
both = Marked.parse("both", {})
`)
  write("Consumer.purs", `module Consumer where
import Control.Promise (Promise)
import Data.Either (Either)
import Effect (Effect)
import Inferred as I
sync :: Effect String
sync = I.sync
later :: Effect (Promise String)
later = I.later
both :: Effect (Either String (Promise String))
both = I.both
`)
  assert.deepEqual(compile(["Consumer.purs", "Inferred.purs", "Control.Promise.purs", "Data.Either.purs"], true, ["--codegen", "js,docs"]), [])
  const docs = readFileSync(join(cwd, "output", "Inferred", "docs.json"), "utf8")
  assert.doesNotMatch(docs, /\$npmCall|\$raw_/)
  assert.deepEqual(Object.keys(await load("Inferred")), ["both", "later", "sync"])
  assert.equal(await (await load("Consumer")).later(), "<p>later</p>\n")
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
  assert.doesNotMatch(readFileSync(join(cwd, "output", "Schema", "docs.json"), "utf8"), /\$NpmObject|\$npmCall/)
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
      transform(cb: (text: string, n: number) => string): string
    }
    export function create(start: number): Counter
    export function apply(cb: (text: string) => string): string
    export function visit(cb: (text: string) => void): string
    export function ready(cb: () => void): void
    export function saved(): Promise<void>
    export function later(mode: string): Promise<string>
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
      transform(cb) { return cb("counter", this.n) }
    }
    export const create = start => new Counter(start)
    export const apply = cb => cb("hello")
    export const visit = cb => { cb("a"); cb("b"); return "done" }
    export const ready = cb => { cb(); return true }
    export const saved = () => Promise.resolve("discard this")
    export const later = mode => {
      if (mode === "throw") throw "sync"
      if (mode === "reject") return Promise.reject("async")
      return Promise.resolve(mode)
    }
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
apply :: (String -> String) -> String -> String
apply f x = f x
grouped :: { label :: String -> String } -> String
grouped schema = apply schema.label("field")
keep :: Effect String -> Effect String
keep x = x
method :: Effect String
method = do
  schema <- Lib.create(7)
  keep schema.label("value=")
`)
  assert.deepEqual(ws.compile("Shadow.purs"), [])
  const api = await ws.load("Shadow")
  assert.equal(api.plain({ label: s => s.toUpperCase() }), "ORDINARY")
  assert.equal(api.grouped({ label: s => s.toUpperCase() }), "FIELD")
  assert.equal(api.method(), "value=7")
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
  assert.equal(error.errorCode, "TransitiveExportError")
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

test("contextual callbacks work on functions and methods and run effects per invocation", async t => {
  const ws = workspace(t)
  statefulPackage(ws)
  ws.write("Callbacks.purs", `module Callbacks where
import Effect (Effect)
import Prelude (Unit, bind)
import npm "stateful" as Lib

identity :: Effect String
identity = Lib.apply(\\name -> name)

method :: Effect String
method = do
  counter <- Lib.create(3)
  counter.transform(\\text _ -> text)

visit :: (String -> Effect Unit) -> Effect String
visit notify = Lib.visit(notify)

ready :: (Unit -> Effect Unit) -> Effect Unit
ready notify = Lib.ready(notify)
`)
  assert.deepEqual(ws.compile("Callbacks.purs"), [])
  const { identity, method, visit, ready } = await ws.load("Callbacks")
  assert.equal(identity(), "hello")
  assert.equal(method(), "counter")
  const seen = []
  const capture = text => () => { seen.push(text) }
  const action = visit(capture)
  assert.deepEqual(seen, [])
  assert.equal(action(), "done")
  assert.equal(ready(capture)(), undefined)
  assert.deepEqual(seen, ["a", "b", undefined])
})

test("PureScript observes synchronous throws, rejections, success and cancellation separately", async t => {
  const ws = workspace(t)
  statefulPackage(ws)
  ws.write("Observe.purs", `module Observe where
import Data.Unit (Unit)
import Effect (Effect)
import JS.Npm.Async (Reason, observe)
import npm "stateful" as Lib

run :: String ->
  { onSuccess :: String -> Effect Unit, onReject :: Reason -> Effect Unit
  , onThrow :: Reason -> Effect Unit, onCancel :: Effect Unit }
  -> Effect (Effect Unit)
run mode = observe (Lib.later(mode))

saved = Lib.saved()
`)
  ws.write("Control.Promise.purs", promiseModule)
  assert.deepEqual(ws.compile(["Observe.purs", "Control.Promise.purs",
    join(root, "support", "JS", "Npm", "Async.purs")]), [])
  const { run, saved } = await ws.load("Observe")
  assert.equal(await saved(), undefined)
  const events = []
  const log = kind => value => () => { events.push([kind, value]) }
  const start = mode => run(mode)({
    onSuccess: log("success"), onReject: log("reject"), onThrow: log("throw"), onCancel: log("cancel")(mode),
  })()
  start("throw")
  start("reject")
  start("ok")
  const cancel = start("late")
  cancel()
  cancel()
  assert.deepEqual(events, [["throw", "sync"], ["cancel", "late"]])
  await Promise.resolve()
  assert.deepEqual(events.slice(2), [["reject", "async"], ["success", "ok"]])
})

test("statements, rows and promises of PureScript go through a database that is typed as any", async t => {
  const { cwd, write, compile, load } = workspace(t)
  mkdirSync(join(cwd, "node_modules/database"), { recursive: true })
  write("node_modules/database/package.json", JSON.stringify({ name: "database", type: "module", types: "./index.d.ts", main: "./index.js" }))
  write("node_modules/database/index.d.ts", `
    declare class Connection {
      private url
      batch(statements: (string | { sql: string; args?: any[] | Record<string, any> })[], mode?: "write" | "read"): Promise<any>
      tables(): Promise<string[]>
    }
    export function connect(config: { url: string; authToken?: string }): Connection
    export const waitUntil: (work: Promise<unknown>) => void | undefined
    export function refresh(tag: string | string[]): Promise<void>
    export function waited(): number
  `)
  write("node_modules/database/index.js", `
    let count = 0
    class Connection {
      constructor(url) { this.url = url }
      async batch(statements, mode) { return { url: this.url, statements, mode } }
      async tables() { return ["items", "orders"] }
    }
    export const connect = ({ url }) => new Connection(url)
    export const waitUntil = work => { work.then(() => { count++ }) }
    export const refresh = async tag => tag
    export const waited = () => count
  `)
  // The one of the package has the same name and kind.
  write("Foreign.purs", "module Foreign where\nforeign import data Foreign :: Type\n")
  write("Control.Promise.purs", promiseModule)
  const header = `import Prelude (Unit, bind)
import Control.Promise (Promise)
import Effect (Effect)
import Foreign (Foreign)
import npm "database" as Database
`
  write("Batches.purs", `module Batches where
${header}
foreign import refresh from "database" :: Array String -> Effect (Promise Unit)

type Statement = { sql :: String, args :: Array Foreign }

run :: String -> Array Statement -> Effect (Promise Foreign)
run url statements = do
  db <- Database.connect({ url })
  db.batch(statements, "write")

sell :: Foreign -> Effect (Promise Foreign)
sell id = do
  db <- Database.connect({ url: "shop" })
  db.batch([ { sql: "insert into orders values (?)", args: [ id ] }, { sql: "update items set stock = stock - 1", args: [] } ], "write")

tables :: Effect (Promise (Array String))
tables = do
  db <- Database.connect({ url: "shop" })
  db.tables()

later :: forall a. Promise Unit -> a -> Effect Unit
later work _ = Database.waitUntil(work)

laterRows :: Promise (Array Foreign) -> Effect Unit
laterRows work = Database.waitUntil(work)

waited :: Effect Number
waited = Database.waited()
`)
  const files = name => [name, "Foreign.purs", "Control.Promise.purs"]
  assert.deepEqual(compile(files("Batches.purs")), [])
  const api = await load("Batches")
  assert.deepEqual(await api.run("here")([{ sql: "select ?", args: [1] }])(),
    { url: "here", statements: [{ sql: "select ?", args: [1] }], mode: "write" })
  assert.deepEqual((await api.sell(7)()).statements,
    [{ sql: "insert into orders values (?)", args: [7] }, { sql: "update items set stock = stock - 1", args: [] }])
  assert.deepEqual(await api.tables(), ["items", "orders"])
  assert.equal(await api.refresh(["a", "b"])(), undefined)
  assert.equal(api.later(Promise.resolve())(1)(), undefined)
  api.laterRows(Promise.resolve([1]))()
  await new Promise(setImmediate)
  assert.equal(api.waited(), 2)

  const failure = body => {
    write("Wrong.purs", `module Wrong where\n${header}${body}\n`)
    return compile(files("Wrong.purs")).map(({ errorCode, position }) => [errorCode, position.startLine])
  }
  // An argument that only any would accept, a mode that doesn't exist, and rows taken for text.
  assert.deepEqual(failure(`run :: Array { sql :: String, args :: Array String } -> Effect (Promise Foreign)
run statements = do
  db <- Database.connect({ url: "" })
  db.batch(statements, "write")`), [["NpmImportError", 10]])
  assert.deepEqual(failure(`run :: Effect (Promise Foreign)
run = do
  db <- Database.connect({ url: "" })
  db.batch([], "writes")`), [["NpmImportError", 10]])
  assert.deepEqual(failure(`run :: Effect (Promise (Array String))
run = do
  db <- Database.connect({ url: "" })
  db.batch([], "write")`).map(([code]) => code), ["TypesDoNotUnify"])
})

test("one lazy worker serves concurrent explicit and inferred modules per compiler process", async t => {
  const ws = workspace(t)
  const wrapper = join(ws.cwd, "trace.mjs")
  ws.write("trace.mjs", `import { appendFileSync } from "node:fs"
appendFileSync("starts", process.argv[2] + "\\n")
await import(${JSON.stringify(pathToFileURL(worker).href)})
`)
  ws.write("Unrelated.purs", "module Unrelated where\none = 1\n")
  assert.deepEqual(ws.compile("Unrelated.purs", wrapper), [])
  const files = [join(root, "native", "Example.purs")]
  for (const name of ["First", "Second", "Third"]) {
    ws.write(name + ".purs", `module ${name} where
import Effect (Effect)
import npm "nanoid" as Id
make :: Effect String
make = Id.nanoid(6)
`)
    files.push(name + ".purs")
  }
  assert.deepEqual(ws.compile(files, wrapper), [])
  assert.equal(readFileSync(join(ws.cwd, "starts"), "utf8"), "--cache\n")
  for (const name of ["First", "Second", "Third"]) assert.equal((await ws.load(name)).make().length, 6)
  assert.equal((await ws.load("Example")).makeId().length, 10)
})

test("two output locations in one build check and import their own package versions", async t => {
  const { write, cwd, compile, load } = workspace(t)
  for (const [name, version, type, value] of [["Outer", "1.0.0", "String", '"one"'], ["Inner", "2.0.0", "Number", "2"]]) {
    const dir = join(name === "Inner" ? "output/Inner" : ".", "node_modules", "shared")
    mkdirSync(join(cwd, dir), { recursive: true })
    write(join(dir, "package.json"), JSON.stringify({
      name: "shared", version, type: "module", exports: { types: "./index.d.ts", default: "./index.js" },
    }))
    write(join(dir, "index.d.ts"), `export function read(): ${type.toLowerCase()}`)
    write(join(dir, "index.js"), `export const read = () => ${value}`)
    write(name + ".purs", `module ${name} where
import Effect (Effect)
import npm "shared" as Lib
read :: Effect ${type}
read = Lib.read()
`)
  }
  assert.deepEqual(compile(["Inner.purs", "Outer.purs"]), [])
  assert.equal((await load("Inner")).read(), 2)
  assert.equal((await load("Outer")).read(), "one")
})

test("PureScript rechecks the body when callback parameters have different contextual types", t => {
  const ws = workspace(t)
  statefulPackage(ws)
  ws.write("Mixed.purs", `module Mixed where
import Effect (Effect)
import Prelude (bind)
import npm "stateful" as Lib

bad :: Effect String
bad = do
  counter <- Lib.create(1)
  counter.transform(\\text count -> if true then text else count)
`)
  const [error] = ws.compile("Mixed.purs")
  assert.equal(error.errorCode, "TypesDoNotUnify")
  assert.match(error.message, /Number/)
  assert.match(error.message, /String/)
  assert.equal(error.position.startLine, 9)
  assert.doesNotMatch(error.message, /\$npmCall/)
})

test("a transitive declaration edit with the same size and mtime fails the dependent module", t => {
  const { cwd, write, compile } = workspace(t)
  mkdirSync(join(cwd, "node_modules/fixture"), { recursive: true })
  write("node_modules/fixture/package.json", JSON.stringify({ name: "fixture", type: "module", main: "./index.js", types: "./index.d.ts" }))
  write("node_modules/fixture/index.js", "export const read = String")
  write("node_modules/fixture/index.d.ts", 'import type { Out } from "./types.js"\nexport declare function read(id: number): Out')
  write("Lib.purs", `module Lib where
import Effect (Effect)
import npm "fixture" as Fx
value = Fx.read(1)
`)
  write("Use.purs", `module Use where
import Effect (Effect)
import Lib (value)
use :: Effect String
use = value
`)
  const types = join(cwd, "node_modules/fixture/types.d.ts")
  const files = ["Lib.purs", "Use.purs"]
  writeFileSync(types, "export type Out = string")
  const stamp = 1700000000
  utimesSync(types, stamp, stamp)
  assert.deepEqual(compile(files), [])

  // Lib still checks, now returning a Number, which Use cannot accept.
  const before = statSync(types)
  writeFileSync(types, "export type Out = number")
  utimesSync(types, stamp, stamp)
  assert.equal(statSync(types).size, before.size)
  assert.equal(statSync(types).mtimeMs, before.mtimeMs)
  const [error] = compile(files)
  assert.equal(error.errorCode, "TypesDoNotUnify")
  assert.match(error.filename, /Use\.purs$/)
  assert.equal(error.position.startLine, 5)
})

const arrayBufferTypes = `module Data.ArrayBuffer.Types where
foreign import data ArrayView :: ArrayViewType -> Type
data ArrayViewType
foreign import data Uint8 :: ArrayViewType
type Uint8Array = ArrayView Uint8
`

const nullableModule = `module Data.Nullable where
foreign import data Nullable :: Type -> Type
type role Nullable representational
foreign import null :: forall a. Nullable a
foreign import notNull :: forall a. a -> Nullable a
`

const nullableJs = `export const null_ = null;
export { null_ as null };
export const notNull = x => x;
`

test("sharp-style default export, Buffer/Uint8Array, literal unions and optional OutputInfo compile and run", async t => {
  const { cwd, write, compile, load } = workspace(t)
  mkdirSync(join(cwd, "node_modules/sharp-like/dist"), { recursive: true })
  write("node_modules/sharp-like/package.json", JSON.stringify({
    name: "sharp-like",
    exports: {
      ".": {
        import: { types: "./dist/index.d.mts", default: "./dist/index.mjs" },
        require: { types: "./dist/index.d.cts", default: "./dist/index.cjs" },
      },
    },
  }))
  write("node_modules/sharp-like/dist/index.d.cts", "declare function wrong(): bigint; export = wrong;")
  write("node_modules/sharp-like/dist/index.cjs", "module.exports = () => 0n;")
  write("node_modules/sharp-like/dist/index.d.mts", `
    /// <reference types="node" />
    export type Channels = 1 | 2 | 3 | 4
    export type CreateChannels = 3 | 4
    export interface FormatEnum { webp: string; png: string }
    export interface OutputInfo {
      format: keyof FormatEnum
      width: number
      height: number
      channels: Channels
      size: number
      premultiplied: boolean
      cropOffsetLeft?: number | undefined
    }
    export interface SharpLike {
      resize(width: number, height: number): SharpLike
      webp(): SharpLike
      toBuffer(options?: { resolveWithObject: false }): Promise<Buffer<ArrayBuffer>>
      toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer<ArrayBuffer>; info: OutputInfo }>
    }
    declare function sharpLike(options: { create: { width: number; height: number; channels: CreateChannels; background: string } }): SharpLike
    declare function sharpLike(input: Buffer | Uint8Array): SharpLike
    export default sharpLike
    export declare function echoNull(x: string | null): string | null
  `)
  write("node_modules/sharp-like/dist/index.mjs", `
    class Pipeline {
      constructor() { this.format = "png"; this.width = 0; this.height = 0 }
      resize(w, h) { this.width = w; this.height = h; return this }
      webp() { this.format = "webp"; return this }
      async toBuffer(opts) {
        const data = Buffer.from([10, 20, 30])
        if (opts?.resolveWithObject) {
          return { data, info: { format: this.format, width: this.width, height: this.height, channels: 4, size: data.length, premultiplied: false } }
        }
        return data
      }
    }
    export default function sharpLike() { return new Pipeline() }
    export const echoNull = x => x
  `)
  write("Data.ArrayBuffer.Types.purs", arrayBufferTypes)
  write("Data.Nullable.purs", nullableModule)
  write("Data.Nullable.js", nullableJs)
  write("Data.Maybe.purs", maybeModule)
  write("Control.Promise.purs", promiseModule)
  write("Image.purs", `module Image where
import Prelude (bind, pure)
import Control.Promise (Promise)
import Data.ArrayBuffer.Types (Uint8Array)
import Data.Maybe (Maybe, maybe)
import Data.Nullable (Nullable)
import Effect (Effect)
import npm "sharp-like" as Sharp

type Info =
  { format :: String
  , width :: Number
  , height :: Number
  , channels :: Number
  , size :: Number
  , premultiplied :: Boolean
  , cropOffsetLeft :: Maybe Number
  }

resizeWithInfo :: Effect (Promise { data :: Uint8Array, info :: Info })
resizeWithInfo = do
  img <- Sharp.default({ create: { width: 64, height: 64, channels: 4, background: "rgba(154, 52, 18, 1)" } })
  resized <- img.resize(32, 32)
  webp <- resized.webp()
  webp.toBuffer({ resolveWithObject: true })

resizeBuffer :: Uint8Array -> Effect (Promise Uint8Array)
resizeBuffer bytes = do
  img <- Sharp.default(bytes)
  resized <- img.resize(16, 16)
  resized.toBuffer()

echo :: Nullable String -> Effect (Maybe String)
echo s = Sharp.echoNull(s)

echoOr :: String -> Nullable String -> Effect String
echoOr fallback s = do
  res <- Sharp.echoNull(s)
  pure (maybe fallback (\\v -> v) res)
`)
  const files = ["Image.purs", "Data.ArrayBuffer.Types.purs", "Data.Nullable.purs", "Data.Maybe.purs", "Control.Promise.purs"]
  assert.deepEqual(compile(files), [])
  const api = await load("Image")
  const maybeMod = await load("Data.Maybe")
  const { data, info } = await api.resizeWithInfo()
  assert.ok(data instanceof Uint8Array)
  assert.deepEqual([...data], [10, 20, 30])
  assert.deepEqual(info, { format: "webp", width: 32, height: 32, channels: 4, size: 3, premultiplied: false, cropOffsetLeft: maybeMod.Nothing.value })
  const buf = await api.resizeBuffer(new Uint8Array([1, 2]))()
  assert.ok(buf instanceof Uint8Array)
  assert.equal(api.echo(null)(), maybeMod.Nothing.value)
  assert.equal(api.echo("ok")().value0, "ok")
  assert.equal(api.echoOr("empty")(null)(), "empty")
  assert.equal(api.echoOr("empty")("ok")(), "ok")

  // Invalid channel literal fails at compile time.
  write("BadImage.purs", `module BadImage where
import Effect (Effect)
import npm "sharp-like" as Sharp
bad = Sharp.default({ create: { width: 64, height: 64, channels: 5, background: "red" } })
`)
  const [err] = compile(["BadImage.purs", "Data.ArrayBuffer.Types.purs", "Data.Nullable.purs", "Data.Maybe.purs", "Control.Promise.purs"])
  assert.equal(err.errorCode, "NpmImportError")
})

test("node:crypto functions compile and execute end-to-end", async t => {
  const { write, compile, load } = workspace(t)
  write("Data.ArrayBuffer.Types.purs", arrayBufferTypes)
  write("Crypto.purs", `module Crypto where
import Prelude (bind)
import Data.ArrayBuffer.Types (Uint8Array)
import Effect (Effect)
import npm "node:crypto" as Crypto

foreign import randomInt from "node:crypto" :: Int -> Int -> Effect Number
foreign import timingSafeEqual from "node:crypto" :: Uint8Array -> Uint8Array -> Effect Boolean

sha256Hex :: String -> Effect String
sha256Hex text = do
  hash <- Crypto.createHash("sha256")
  _ <- hash.update(text)
  hash.digest("hex")

sha256Bytes :: Uint8Array -> Effect String
sha256Bytes bytes = do
  hash <- Crypto.createHash("sha256")
  _ <- hash.update(bytes)
  hash.digest("hex")

randomHex :: Effect String
randomHex = do
  buf <- Crypto.randomBytes(32)
  buf.toString("hex")

equalStrings :: String -> String -> Effect Boolean
equalStrings a b = do
  ha <- Crypto.createHash("sha256")
  _ <- ha.update(a)
  da <- ha.digest()
  hb <- Crypto.createHash("sha256")
  _ <- hb.update(b)
  db <- hb.digest()
  Crypto.timingSafeEqual(da, db)
`)
  assert.deepEqual(compile(["Crypto.purs", "Data.ArrayBuffer.Types.purs"]), [])
  const api = await load("Crypto")
  assert.equal(api.sha256Hex("hello")(), "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
  assert.equal(api.sha256Bytes(new TextEncoder().encode("hello"))(), "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
  assert.equal(api.randomHex().length, 64)
  const n = api.randomInt(0)(1000000)()
  assert.ok(n >= 0 && n < 1000000)
  assert.equal(api.equalStrings("secret")("secret")(), true)
  assert.equal(api.equalStrings("secret")("other")(), false)
  assert.equal(api.timingSafeEqual(new Uint8Array([1, 2]))(new Uint8Array([1, 2]))(), true)
})

test("purs graph accepts --npm-worker", t => {
  const { cwd, write } = workspace(t)
  write("UsesNpm.purs", `module UsesNpm where
import Effect (Effect)
import npm "nanoid" as Id
make :: Effect String
make = Id.nanoid(6)
`)
  const run = spawnSync(purs, ["graph", "--npm-worker", worker, "UsesNpm.purs", ...dependencies],
    { cwd, encoding: "utf8", timeout: 30000 })
  assert.equal(run.status, 0, run.stderr)
  const graph = JSON.parse(run.stdout)
  assert.deepEqual(graph.UsesNpm.depends, ["Effect"])
})

test("bare qualified npm property-chain reads compile, copy records, and restore names in errors", async t => {
  const { cwd, write, compile, load } = workspace(t)
  mkdirSync(join(cwd, "node_modules/sharp-meta/dist"), { recursive: true })
  write("node_modules/sharp-meta/package.json", JSON.stringify({
    name: "sharp-meta",
    exports: { ".": { import: { types: "./dist/index.d.mts", default: "./dist/index.mjs" } } },
  }))
  write("node_modules/sharp-meta/dist/index.d.mts", `
    export interface Versions { sharp: string; vips: string; glib?: string }
    declare function sharp(input: string): string
    declare namespace sharp {
      const versions: Versions
      const service: { ping(tag: string): string }
    }
    export default sharp
    export declare const tag: string
    export declare function addOne(n: number): number
  `)
  write("node_modules/sharp-meta/dist/index.mjs", `
    function sharp(input) { return "img:" + input }
    sharp.versions = { sharp: "0.35.6", vips: "8.17.0", internal: 99 }
    sharp.service = { ping(t) { return "pong:" + t } }
    export default sharp
    export const tag = "meta-v1"
    export const addOne = n => n + 1
  `)
  write("Data.Maybe.purs", maybeModule)
  write("Reads.purs", `module Reads where
import Prelude (bind)
import Data.Maybe (Maybe)
import Effect (Effect)
import npm "sharp-meta" as Sharp
import npm "node:crypto" as Crypto

sharpVersion :: Effect String
sharpVersion = Sharp.default.versions.sharp

allVersions :: Effect { sharp :: String, vips :: String, glib :: Maybe String }
allVersions = Sharp.default.versions

glibVersion :: Effect (Maybe String)
glibVersion = Sharp.default.versions.glib

bareTag :: Effect String
bareTag = Sharp.tag

callStillWorks :: Effect String
callStillWorks = Sharp.default("ok")

rsaPadding :: Effect Number
rsaPadding = Crypto.constants."RSA_PKCS1_PADDING"

inlineConstantArg :: Effect Number
inlineConstantArg = Sharp.addOne(Crypto.constants."RSA_PKCS1_PADDING")

boundHandleRead :: Effect String
boundHandleRead = do
  svc <- Sharp.default.service
  svc.ping("hi")
`)
  assert.deepEqual(compile(["Reads.purs", "Data.Maybe.purs"], true, ["--codegen", "js,docs"]), [])
  const docs = readFileSync(join(cwd, "output", "Reads", "docs.json"), "utf8")
  assert.doesNotMatch(docs, /\$npmCall|\$NpmObject|\$raw_/)
  const api = await load("Reads")
  const maybeMod = await load("Data.Maybe")
  assert.equal(api.sharpVersion(), "0.35.6")
  const versions = api.allVersions()
  assert.deepEqual(versions, { sharp: "0.35.6", vips: "8.17.0", glib: maybeMod.Nothing.value })
  versions.sharp = "changed"
  assert.equal(api.allVersions().sharp, "0.35.6")
  assert.equal(api.glibVersion(), maybeMod.Nothing.value)
  assert.equal(api.bareTag(), "meta-v1")
  assert.equal(api.callStillWorks(), "img:ok")
  const rsa = api.rsaPadding()
  assert.equal(typeof rsa, "number")
  assert.equal(api.inlineConstantArg(), rsa + 1)
  assert.equal(api.boundHandleRead(), "pong:hi")

  // Missing nested property reports NpmImportError at the property chain's line.
  write("MissingProp.purs", `module MissingProp where
import Effect (Effect)
import npm "sharp-meta" as Sharp
bad :: Effect String
bad = Sharp.default.versions.nope
`)
  const [missingErr] = compile(["MissingProp.purs", "Data.Maybe.purs"])
  assert.equal(missingErr.errorCode, "NpmImportError")
  assert.equal(missingErr.position.startLine, 5)
  assert.match(missingErr.message, /nope/)

  // Type mismatch restores the readable property path instead of $npmCall.
  write("WrongType.purs", `module WrongType where
import Effect (Effect)
import npm "sharp-meta" as Sharp
bad :: Effect Int
bad = Sharp.default.versions.sharp
`)
  const [typeErr] = compile(["WrongType.purs", "Data.Maybe.purs"])
  assert.equal(typeErr.errorCode, "TypesDoNotUnify")
  assert.equal(typeErr.position.startLine, 5)
  assert.doesNotMatch(typeErr.message, /\$npmCall/)
})

test("monorepo leaf @types/node resolves node:crypto and /// <reference types='node' /> when compiled from root", async t => {
  // Place outside npm-interop so no ambient node_modules/@types/node exists above output/.
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "purs-monorepo-")))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const write = (rel, contents) => {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true })
    writeFileSync(join(cwd, rel), contents)
  }
  const compile = files => {
    const run = spawnSync(purs, ["compile", "--json-errors", "--npm-worker", worker, ...files, ...dependencies],
      { cwd, encoding: "utf8", timeout: 60000 })
    if (run.error) throw run.error
    assert.ok(run.stdout.trim(), run.stderr || run.signal)
    const { errors } = JSON.parse(run.stdout)
    assert.equal(run.status, errors.length ? 1 : 0, run.stderr)
    return errors
  }

  write("apps/web/src/Data/ArrayBuffer/Types.purs", arrayBufferTypes)
  write("apps/web/src/Server/Crypto.purs", `module Server.Crypto where
import Prelude (bind)
import Effect (Effect)
import npm "node:crypto" as Crypto

sha256 :: String -> Effect String
sha256 text = do
  h <- Crypto.createHash("sha256")
  _ <- h.update(text)
  h.digest("hex")

rsaPadding :: Effect Number
rsaPadding = Crypto.constants."RSA_PKCS1_PADDING"
`)
  write("node_modules/buf-lib/package.json", JSON.stringify({
    name: "buf-lib",
    exports: { ".": { import: { types: "./index.d.mts", default: "./index.mjs" } } },
  }))
  write("node_modules/buf-lib/index.d.mts", '/// <reference types="node" />\nexport declare function bytes(): Buffer\n')
  write("node_modules/buf-lib/index.mjs", "export const bytes = () => Buffer.from([4, 5, 6])\n")
  write("apps/web/src/Server/Image.purs", `module Server.Image where
import Data.ArrayBuffer.Types (Uint8Array)
import Effect (Effect)
import npm "buf-lib" as Buf

readBytes :: Effect Uint8Array
readBytes = Buf.bytes()
`)

  const files = [
    "apps/web/src/Data/ArrayBuffer/Types.purs",
    "apps/web/src/Server/Crypto.purs",
    "apps/web/src/Server/Image.purs",
  ]
  // Before installing @types/node in apps/web, compiling node:crypto fails.
  const before = compile(["apps/web/src/Server/Crypto.purs"])
  assert.equal(before[0].errorCode, "NpmImportError")

  // Install @types/node ONLY inside the leaf package apps/web/node_modules/@types/node.
  mkdirSync(join(cwd, "apps/web/node_modules/@types"), { recursive: true })
  symlinkSync(join(root, "node_modules/@types/node"), join(cwd, "apps/web/node_modules/@types/node"), "dir")

  assert.deepEqual(compile(files), [])
  const cryptoMod = await import(pathToFileURL(join(cwd, "output/Server.Crypto/index.js")).href)
  assert.equal(cryptoMod.sha256("hello")(), "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
  assert.equal(typeof cryptoMod.rsaPadding(), "number")
  const imageMod = await import(pathToFileURL(join(cwd, "output/Server.Image/index.js")).href)
  assert.deepEqual([...imageMod.readBytes()], [4, 5, 6])
})

test("discriminated unions, Maybe/Either/Nullable inputs, round-trips, and missing boundary packages", async t => {
  const { cwd, write, compile, load } = workspace(t)
  mkdirSync(join(cwd, "node_modules/native-boundary"), { recursive: true })
  write("node_modules/native-boundary/package.json", JSON.stringify({
    name: "native-boundary", type: "module", types: "./index.d.ts", main: "./index.js",
  }))
  write("node_modules/native-boundary/index.d.ts", `
    export declare function outcome(ok: boolean): { ok: true; data: string } | { ok: false; error: string }
    export declare function optInput(label?: string): string
    export declare function eitherInput(value: string | number): string
    export declare function makeNull(present: boolean): string | null
    export declare function takeNull(value: string | null): string
  `)
  write("node_modules/native-boundary/index.js", `
    export const outcome = ok => ok ? { ok: true, data: "yay", secret: 1 } : { ok: false, error: "bad", secret: 2 }
    export const optInput = label => label === undefined ? "missing" : "got:" + label
    export const eitherInput = value => typeof value + ":" + value
    export const makeNull = present => present ? "yes" : null
    export const takeNull = value => value === null ? "exact-null" : "str:" + value
  `)
  write("Data.Either.purs", eitherModule)
  write("Data.Maybe.purs", maybeModule)
  write("Data.Nullable.purs", nullableModule)
  write("Data.Nullable.js", nullableJs)
  write("Boundary.purs", `module Boundary where
import Prelude (bind, pure, (<>))
import Data.Either (Either(..))
import Data.Maybe (Maybe(..))
import Effect (Effect)
import npm "native-boundary" as NB

foreign import eitherInput from "native-boundary" :: Either String Number -> Effect String
foreign import optInput from "native-boundary" :: Maybe String -> Effect String
foreign import makeNull from "native-boundary" :: Boolean -> Effect (Maybe String)

runOutcome :: Boolean -> Effect String
runOutcome ok = do
  res <- NB.outcome(ok)
  pure case res of
    Left e -> "err:" <> e.error
    Right d -> "ok:" <> d.data

directOpt :: Maybe String -> Effect String
directOpt label = NB.optInput(label)

directEither :: Either String Number -> Effect String
directEither value = NB.eitherInput(value)

roundTripNull :: Boolean -> Effect String
roundTripNull present = do
  v <- NB.makeNull(present)
  NB.takeNull(v)
`)
  const files = ["Boundary.purs", "Data.Either.purs", "Data.Maybe.purs", "Data.Nullable.purs"]
  assert.deepEqual(compile(files), [])
  const api = await load("Boundary")
  const eitherMod = await load("Data.Either")
  const maybeMod = await load("Data.Maybe")
  assert.equal(api.runOutcome(true)(), "ok:yay")
  assert.equal(api.runOutcome(false)(), "err:bad")
  assert.equal(api.optInput(maybeMod.Nothing.value)(), "missing")
  assert.equal(api.optInput(maybeMod.Just.create("x"))(), "got:x")
  assert.equal(api.directOpt(maybeMod.Nothing.value)(), "missing")
  assert.equal(api.directOpt(maybeMod.Just.create("y"))(), "got:y")
  assert.equal(api.eitherInput(eitherMod.Left.create("hi"))(), "string:hi")
  assert.equal(api.eitherInput(eitherMod.Right.create(42))(), "number:42")
  assert.equal(api.directEither(eitherMod.Left.create("a"))(), "string:a")
  assert.equal(api.directEither(eitherMod.Right.create(7))(), "number:7")
  assert.equal(api.makeNull(false)(), maybeMod.Nothing.value)
  assert.equal(api.makeNull(true)().value0, "yes")
  assert.equal(api.roundTripNull(false)(), "exact-null")
  assert.equal(api.roundTripNull(true)(), "str:yes")

  // Missing Control.Promise dependency gives a clear NpmImportError naming aff-promise.
  write("MissingPromise.purs", `module MissingPromise where
import npm "marked" as Marked
later = Marked.parse("hi", { async: true })
`)
  const [missing] = compile("MissingPromise.purs")
  assert.equal(missing.errorCode, "NpmImportError")
  assert.match(missing.message, /Control\.Promise\.Promise/)
  assert.match(missing.message, /aff-promise/)
})

test("--codegen corefn emits generated foreign.js and companion foreign.original.js", t => {
  const { cwd, write, compile } = workspace(t)
  write("CoreFnMixed.purs", `module CoreFnMixed where
import npm "nanoid" as Id
foreign import original :: String
fresh = Id.nanoid(8)
`)
  write("CoreFnMixed.js", 'export const original = "ok";\n')
  assert.deepEqual(compile("CoreFnMixed.purs", true, ["--codegen", "corefn"]), [])
  assert.equal(existsSync(join(cwd, "output", "CoreFnMixed", "corefn.json")), true)
  assert.equal(existsSync(join(cwd, "output", "CoreFnMixed", "foreign.js")), true)
  assert.equal(existsSync(join(cwd, "output", "CoreFnMixed", "foreign.original.js")), true)
  assert.match(readFileSync(join(cwd, "output", "CoreFnMixed", "foreign.js"), "utf8"), /foreign\.original\.js/)
})
