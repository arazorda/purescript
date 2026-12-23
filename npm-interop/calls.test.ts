import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { pathToFileURL } from "node:url"
import { check } from "./checker.ts"
import { NpmProject } from "./project.ts"
import type { Arg, CallSpec, Output, Primitive } from "./protocol.ts"

function write(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, text)
}

const Left = <A>(value: A) => ({ tag: "Left" as const, value })
const Right = <B>(value: B) => ({ tag: "Right" as const, value })
const either = <A, B, C>(f: (a: A) => C) => (g: (b: B) => C) => (e: { tag: "Left", value: A } | { tag: "Right", value: B }) =>
  e.tag === "Left" ? f(e.value) : g(e.value)
const Nothing = { tag: "Nothing" as const }
const Just = <A>(value: A) => ({ tag: "Just" as const, value })
const maybe = <A, B>(b: B) => (f: (a: A) => B) => (m: { tag: "Nothing" } | { tag: "Just", value: A }) =>
  m.tag === "Nothing" ? b : f(m.value)

const call = (specifier: string) => (member: string, ...args: Arg[]): CallSpec =>
  ({ member, target: { tag: "package", specifier }, args })
const [data, counter, hooks, lists] = [call("fixture"), call("counter"), call("hooks"), call("lists")]

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "purs-npm-calls-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function pkg(name: string, types: string, js = "") {
    const dir = join(root, "node_modules", name)
    write(join(dir, "package.json"), JSON.stringify({ name, type: "module", types: "./index.d.ts", main: "./index.js" }))
    write(join(dir, "index.d.ts"), types)
    write(join(dir, "index.js"), js)
  }
  pkg("fixture", `
    /// <reference path="./ambient.d.ts" />
    export declare function configure(options: { mode: "a" | "b"; size?: number; label?: string }): string
    export declare function either(flag: boolean): Promise<string> | string
    export declare function pair(flag: boolean): string | number
    export declare function keys(options: { "__proto__"?: string; "a-b"?: string; "x\\"y"?: string }): string
    export declare function nested(options: { inner: { on: boolean } }): boolean
    export declare function same<T>(x: T): T
    export declare function scale(n: 1 | 2 | number): number
    export declare function many(flag: boolean): string | number | boolean
    export declare function maybe(): string | undefined
    export declare function onlyNull(): null
    export declare function loose(x: any): string
    export declare function bag(options: { [key: string]: any }): string
    export declare function free<T>(): T
    export declare function vague(): any
    export declare function hidden(): Promise<any>
    export declare function big(): bigint
    interface Loop { next: Loop }
    export declare function recursive(): Loop
  `, `export function keys(options) { return JSON.stringify(Object.getOwnPropertyNames(options)) }`)
  write(join(root, "node_modules/fixture/ambient.d.ts"), 'declare module "phantom" { export function read(): string }')
  pkg("counter", `
    export declare class Counter {
      #private
      next(by: number): number
    }
    export declare function counter(label: string): Counter
    export declare function maybeCounter(): Counter | undefined
    export declare function wrap<T>(value: T): { value: T }
    export declare function either(flag: boolean): Counter | string
    export declare function maybe(): { name: string; age?: number }
    export declare function open(): Record<string, string>
    export declare function empty(): {}
    export declare function nested(): { inner: Counter }
    export declare function items(): string[] & { first: string }
    export declare function pending(): Promise<Counter>
    export declare function shapes(flag: boolean): { a: number } | { b: string }
    export declare function shapesMaybe(flag: boolean): { a: number } | { b: string } | undefined
    export declare function remote(flag: boolean): Promise<{ n: number }> | { n: number }
    export declare function mixed(flag: boolean): { n: number } | string
    export declare function shapesLater(flag: boolean): Promise<{ a: number } | { b: string }>
    export declare function outcome(ok: boolean): { ok: true; data: string } | { ok: false; error: string }
    export declare function tagged(kind: "a" | "b" | "c"): { kind: "a" | "b"; x: number } | { kind: "c"; y: string }
    export declare function takeEither(x: string | number): string
    export declare function takeNullOnly(x: string | null): string
    export declare function makeNullOnly(present: boolean): string | null
    export declare function takeUndefOnly(x?: string): string
    export declare function makeUndefOnly(present: boolean): string | undefined
  `, `
    import { runInNewContext } from "node:vm"
    export function remote(flag) {
      return flag ? runInNewContext("Promise.resolve({ n: 2, extra: true })") : { n: 3, extra: true }
    }
    export function mixed(flag) { return flag ? { n: 1 } : "text" }
    export function outcome(ok) { return ok ? { ok: true, data: "yes", secret: 1 } : { ok: false, error: "no", secret: 2 } }
    export function tagged(kind) { return kind === "c" ? { kind: "c", y: "hi", secret: 1 } : { kind, x: 7, secret: 2 } }
    export function takeEither(x) { return typeof x + ":" + x }
    export function takeNullOnly(x) { return x === null ? "is-null" : "val:" + x }
    export function makeNullOnly(present) { return present ? "ok" : null }
    export function takeUndefOnly(x) { return x === undefined ? "is-undef" : "val:" + x }
    export function makeUndefOnly(present) { return present ? "ok" : undefined }
  `)
  pkg("hooks", `
    export declare function each(label: string, f: (item: string, n: number) => void): number
    export declare function twice(f: () => void): number
    export declare function choose(f: (x: "a" | "b") => boolean): boolean
    export declare function format(f: (n: number) => string): string
    export declare function ignore(f: (n: number) => void): number
    export declare function optional(f: (x?: string) => void): number
    export declare function rest(f: (...xs: string[]) => void): number
    export declare function loose(f: (x: any) => void): number
    export declare function opaque(f: (x: { a: string }) => void): number
    export declare function mystery(f: (x: unknown) => void): number
    export declare function maybe(f: (x: string | undefined) => void): number
    export declare function untyped(f: any): number
    export declare function free<T>(f: (x: T) => T): T
  `)
  pkg("lists", `
    export declare function join(items: string[]): string
    export declare function split(text: string): readonly string[]
    export declare function rows(): { id: number; tags: string[] }[]
    export declare function change(rows: { id: number; tags: string[] }[]): number
    export declare function either(flag: boolean): string | string[]
    export declare function pair(items: [string, string]): string
    export declare function some(items: [string, ...string[]]): string
    export declare function options(items: { mode: "a" | "b"; size?: number }[]): string
    export declare function loose(items: any[]): number
    export declare function batch(items: (string | { sql: string; args?: any[] | Record<string, any> })[], mode?: string): Promise<any>
    export declare function same<T>(items: T[]): T[]
    export declare function tuple(): [string, number]
    export declare function maybe(): (string | undefined)[]
    export declare function vague(): any
    export declare function unknown(): unknown
    export declare function anys(): any[]
    export declare function bag(): { value: any }
    export declare function maybeBag(): { value: any } | null
    export declare function named(x: { value: string }): string
    export declare function maybeNamed(x: { value: string } | null): string
    export declare function acceptNull(x: string | null): string
    export declare function acceptUndef(x?: string): string
    export declare function acceptNullableRow(x: { tags: string[] } | null): number
    export declare const anything: any
    export declare function wait(work: Promise<unknown>): void | undefined
    export declare function waitText(work: Promise<string>): void
    export declare function waitRow(work: Promise<{ tags: string[] }>): Promise<number>
    export declare function waitAny(work: Promise<any>): void
    export declare function take(value: unknown): string
    export declare function text(value: string): string
    export declare function open(values: Record<string, any>): string
  `, `
    export const join = items => items.join()
    export const split = text => text.split("")
    const kept = [{ id: 1, tags: ["a"], secret: true }]
    export const rows = () => kept
    export const change = rows => { rows[0].tags.push("changed"); rows.pop(); return kept.length + kept[0].tags.length }
    export const either = flag => flag ? "text" : ["list"]
    export const batch = async (items, mode) => ({ items, mode })
    export const wait = work => { work.catch(() => {}); return "ignored" }
    export const waitRow = async work => (await work).tags.push("changed")
    export const acceptNullableRow = row => row ? row.tags.push("changed") : 0
  `)
  const output = join(root, "output", "Main")
  const npm = new NpmProject()
  const linkNodeTypes = () => {
    mkdirSync(join(root, "node_modules", "@types"), { recursive: true })
    symlinkSync(join(import.meta.dirname, "node_modules", "@types", "node"), join(root, "node_modules", "@types", "node"), "dir")
  }
  const run = (calls: CallSpec[]) => check(npm, output, calls.map((call, i) => ({ binding: `call${i}`, ...call })))
  async function accepted(calls: CallSpec[]) {
    const outcome = await run(calls)
    assert.ok("response" in outcome, JSON.stringify(outcome))
    return outcome.response
  }
  return {
    root,
    pkg,
    linkNodeTypes,
    accepted,
    // Check each call alone, since a type error hides any later problems.
    async rejected(calls: CallSpec[]) {
      const outcomes = await Promise.all(calls.map(call => run([call])))
      return calls.flatMap(({ member }, i) => "response" in outcomes[i]! ? [] : [member])
    },
    async load(calls: CallSpec[]) {
      const res = await accepted(calls)
      const file = join(output, "foreign.mjs")
      write(file, res.js)
      const mod = await import(pathToFileURL(file).href)
      const helperValues = {
        eitherOut: [Left, Right],
        eitherIn: [either],
        maybeOut: [Nothing, Just],
        maybeIn: [maybe],
      }
      const bound: Record<string, any> = {}
      calls.forEach((_, i) => {
        const name = `call${i}`
        const helpers = res.calls[i]!.helpers
        let fn = mod[helpers.length ? `$raw_${name}` : name]
        for (const h of helpers) {
          for (const arg of helperValues[h]) fn = fn(arg)
        }
        bound[name] = fn
      })
      return bound
    },
  }
}

const value = (type: Primitive): Arg => ({ tag: "value", type })
const literal = (value: boolean | string | number): Arg => ({ tag: "literal", value })
const [foreign, uint8array, nothing]: Arg[] = [{ tag: "foreign" }, { tag: "uint8array" }, { tag: "promise", value: null }]
const items = (...items: Arg[]): Arg => ({ tag: "items", items })
const array = (item: Arg): Arg => ({ tag: "array", item })
const nullable = (value: Arg): Arg => ({ tag: "nullable", value })
const maybeArg = (value: Arg): Arg => ({ tag: "maybe", value })
const eitherArg = (left: Arg, right: Arg): Arg => ({ tag: "either", left, right })
const promise = (value: Arg): Arg => ({ tag: "promise", value })
const result = (call: string): Arg => ({ tag: "result", call })
const record = (fields: Record<string, Arg>): Arg => ({ tag: "record", fields: Object.entries(fields) })

test("normalizes results with plain values before promises", async t => {
  const { calls } = await project(t).accepted([
    data("either", value("Boolean")),
    data("pair", literal(true)),
    data("same", value("String")),
    data("same", literal(3)),
    data("nested", record({ inner: record({ on: value("Boolean") }) })),
    data("scale", value("Int")),
  ])
  const [string, number] = [{ tag: "String" }, { tag: "Number" }]
  assert.deepEqual(calls.map(call => call.result), [
    { tag: "union", members: [string, { tag: "promise", value: string }] },
    { tag: "union", members: [string, number] },
    string,
    number,
    { tag: "Boolean" },
    number,
  ])
})

test("rejects what meets any and results PureScript cannot represent", async t => {
  const calls = [
    data("many", value("Boolean")),
    data("onlyNull"),
    data("loose", value("Int")),
    data("bag", record({ anything: literal(1) })),
    data("big"),
    data("recursive"),
  ]
  assert.deepEqual(await project(t).rejected(calls), calls.map(call => call.member))
})

test("record keys stay data, even when they look like code or a prototype", async t => {
  const { load, rejected } = project(t)
  const adapter = await load([
    data("keys", record({ ["__proto__"]: value("String"), "a-b": literal("}); throw 1; ({"), "x\"y": value("String") })),
  ])
  const keys = adapter.call0({ ["__proto__"]: "p", "a-b": "}); throw 1; ({", "x\"y": "q" })()
  assert.deepEqual(JSON.parse(keys).sort(), ["__proto__", "a-b", "x\"y"])
  const excess = data("configure", record({ mode: literal("a"), ["__proto__"]: literal(1) }))
  assert.deepEqual(await rejected([excess]), ["configure"])
})

test("never lets an opaque value or an unsafe type leak into data", async t => {
  const { accepted, rejected } = project(t)
  assert.deepEqual(await rejected([
    counter("counter", value("String")),
    counter("maybeCounter"),
    counter("nested"),
    counter("pending"),
    counter("either", value("Boolean")),
    counter("open"),
    counter("empty"),
    counter("shapesMaybe", value("Boolean")),
    counter("shapesLater", value("Boolean")),
    counter("wrap", value("String")),
  ]), ["maybeCounter", "nested", "pending", "either", "open", "empty", "shapesMaybe", "shapesLater"])
  await assert.rejects(accepted([counter("counter", value("String")), counter("wrap", { tag: "result", call: "call0" })]))
})

test("copies a record inside a union only when it is the record", async t => {
  const calls = [counter("mixed", value("Boolean")), counter("items"), counter("shapes", value("Boolean"))]
  const { accepted, load } = project(t)
  assert.deepEqual((await accepted(calls)).calls.map(call => call.result), [
    { tag: "union", members: [{ tag: "String" }, { tag: "record", fields: [["n", { tag: "Number" }]] }] },
    // Two records cannot be told apart, so the call's result stays whole.
    { tag: "Opaque" }, { tag: "Opaque" },
  ])
  const adapter = await load(calls.slice(0, 1))
  assert.deepEqual(adapter.call0(true)(), Right({ n: 1 }))
  assert.equal(adapter.call0(false)().tag, "Left")
  assert.deepEqual(adapter.call0(false)(), Left("text"))
})

test("checks callback inputs, results and annotations against the library", async t => {
  const callback = (inputs: (Primitive | null)[], output: Output, effect: boolean): Arg =>
    ({ tag: "callback", inputs, output, effect })
  const [unit, number]: Output[] = [{ tag: "unit" }, { tag: "value", type: "Number" }]
  const { accepted, rejected } = project(t)
  // A library that ignores the result accepts any value.
  const { calls } = await accepted([
    hooks("choose", callback([null], { tag: "value", type: "Boolean" }, false)),
    hooks("ignore", callback([null], number!, false)),
  ])
  assert.deepEqual(calls.map(call => call.callbacks), [[["String"]], [["Number"]]])
  const invalid = [
    hooks("optional", callback([null], unit!, true)),
    hooks("rest", callback([null], unit!, true)),
    hooks("loose", callback([null], unit!, true)),
    hooks("opaque", callback([null], unit!, true)),
    hooks("mystery", callback([null], unit!, true)),
    hooks("maybe", callback(["String"], unit!, true)),
    hooks("untyped", callback([null], unit!, true)),
    hooks("format", callback([null], number!, false)),
    hooks("each", value("String"), callback(["Number", null], unit!, true)),
    hooks("free", callback([null], { tag: "input", index: 0 }, false)),
    hooks("twice", callback([null], unit!, true)),
    hooks("each", value("String"), callback(["String", null, null], unit!, true)),
  ]
  assert.deepEqual(await rejected(invalid), invalid.map(call => call.member))
})

test("a promise from another realm keeps its branch and copies its resolved record", async t => {
  const adapter = await project(t).load([counter("remote", value("Boolean"))])
  const remote = adapter.call0(true)()
  assert.equal(remote.tag, "Right")
  assert.deepEqual(await remote.value, { n: 2 })
  assert.deepEqual(adapter.call0(false)(), Left({ n: 3 }))
})

test("an ambient declaration cannot supply a missing runtime package", async t => {
  const { accepted } = project(t)
  await assert.rejects(accepted([data("scale", value("Int")), call("phantom")("read")]), /phantom.*cannot resolve/i)
})

test("arrays keep the type of their items, and any becomes foreign", async t => {
  const { calls } = await project(t).accepted([
    lists("split", value("String")),
    lists("rows"),
    lists("either", value("Boolean")),
    lists("same", array(value("Int"))),
    lists("same", array(foreign!)),
    lists("vague"),
    lists("unknown"),
    lists("anys"),
    lists("bag"),
    data("hidden"),
    lists("wait", nothing!),
  ])
  const [string, number, any] = [{ tag: "String" }, { tag: "Number" }, { tag: "Foreign" }]
  const arrayOf = (item: object) => ({ tag: "array", item })
  assert.deepEqual(calls.map(call => call.result), [
    arrayOf(string),
    arrayOf({ tag: "record", fields: [["id", number], ["tags", arrayOf(string)]] }),
    { tag: "union", members: [string, arrayOf(string)] },
    arrayOf(number),
    arrayOf(any),
    any,
    any,
    arrayOf(any),
    { tag: "record", fields: [["value", any]] },
    { tag: "promise", value: any },
    { tag: "Unit" },
  ])
})

test("an array fits only where its length and its items do", async t => {
  const { accepted, rejected } = project(t)
  const statement = (args: Arg) => record({ sql: value("String"), args })
  await accepted([
    lists("join", array(value("String"))),
    lists("join", items()),
    lists("pair", items(value("String"), literal("b"))),
    lists("some", items(literal("a"))),
    lists("options", items(record({ mode: literal("a") }), record({ mode: literal("b"), size: value("Int") }))),
    lists("options", array(record({ mode: literal("a") }))),
    lists("batch", array(statement(array(foreign!))), literal("write")),
    lists("batch", items(statement(items()), literal("select 1"), statement(items(foreign!))), literal("write")),
    lists("loose", array(foreign!)),
  ])
  const invalid = [
    lists("join", array(value("Int"))),
    lists("join", items(value("String"), literal(1))),
    // Nobody knows how many there are.
    lists("pair", array(value("String"))),
    lists("some", array(value("String"))),
    lists("pair", items(value("String"))),
    lists("some", items()),
    lists("options", array(record({ mode: literal("a"), sizes: literal(1) }))),
    lists("options", array(record({ mode: value("String") }))),
    // Only a foreign value can meet any.
    lists("loose", array(value("String"))),
    lists("loose", items(literal(1))),
    lists("batch", array(statement(array(value("String"))))),
    lists("join", array(foreign!)),
    lists("text", foreign!),
    lists("tuple"),
    lists("maybe"),
  ]
  assert.deepEqual(await rejected(invalid), invalid.map(call => call.member).filter(member => member !== "tuple" && member !== "maybe"))
})

test("an any that a call returned meets nothing but any and unknown", async t => {
  const { accepted, rejected } = project(t)
  await accepted([
    lists("vague"), lists("take", result("call0")), lists("anys"), lists("loose", result("call2")),
    data("hidden"), lists("wait", result("call4")), lists("waitAny", result("call4")),
    lists("bag"), lists("open", result("call7")),
    lists("same", items(literal("a"))), lists("join", result("call9")),
  ])
  const after = async (first: CallSpec, ...then: CallSpec[]) => {
    for (const call of then) await assert.rejects(accepted([first, call]), /any/, call.member)
  }
  const method = (member: string): CallSpec => ({ member, target: { tag: "result", call: "call0" }, args: [] })
  await after(lists("vague"), lists("text", result("call0")), lists("join", result("call0")), lists("text", { tag: "effect", call: "call0" }),
    lists("join", items(result("call0"))), method("anything"))
  await after(lists("anys"), lists("join", result("call0")))
  await after(data("hidden"), lists("waitText", result("call0")))
  await after(lists("bag"), lists("named", result("call0")), method("value"))
  await after(lists("maybeBag"), lists("maybeNamed", result("call0")))
  await after(lists("split", literal("ab")), lists("loose", result("call0")))
  assert.deepEqual(await rejected([lists("anything"), lists("waitAny", promise(value("String"))), lists("loose", nullable(value("String")))]),
    ["anything", "waitAny", "loose"])
})

test("optional fields and nullish unions map to maybe without weakening null safety", async t => {
  const { accepted, rejected, load } = project(t)
  const { calls } = await accepted([
    data("maybe"),
    counter("maybe"),
    lists("maybe"),
    lists("acceptNull", nullable(value("String"))),
    lists("acceptUndef", maybeArg(value("String"))),
    lists("acceptNullableRow", nullable(record({ tags: array(value("String")) }))),
  ])
  const [string, number] = [{ tag: "String" }, { tag: "Number" }]
  assert.deepEqual(calls.map(call => call.result), [
    { tag: "maybe", value: string },
    { tag: "record", fields: [["name", string], ["age", { tag: "maybe", value: number }]] },
    { tag: "array", item: { tag: "maybe", value: string } },
    string,
    string,
    number,
  ])
  // PureScript Nullable can be null at runtime, so TypeScript rejects it where only undefined is allowed.
  // PureScript Maybe passes undefined for Nothing, so TypeScript rejects it where only null is allowed.
  assert.deepEqual(await rejected([
    lists("acceptUndef", nullable(value("String"))),
    lists("acceptNull", maybeArg(value("String"))),
    lists("text", nullable(value("String"))),
    lists("text", maybeArg(value("String"))),
    lists("loose", maybeArg(value("String"))),
  ]), ["acceptUndef", "acceptNull", "text", "text", "loose"])
  const adapter = await load([lists("acceptNullableRow", nullable(record({ tags: array(value("String")) })))])
  assert.equal(adapter.call0(null)(), 0)
  const tags = ["a"]
  assert.equal(adapter.call0({ tags })(), 2)
  assert.deepEqual(tags, ["a"])
})

test("discriminated record unions, Either inputs, and Maybe/Either round-trips stay sound", async t => {
  const { accepted, rejected, load } = project(t)
  const { calls } = await accepted([
    counter("outcome", value("Boolean")),
    counter("tagged", literal("a")),
    counter("takeEither", eitherArg(value("String"), value("Number"))),
    counter("makeNullOnly", value("Boolean")),
    counter("takeNullOnly", result("call3")),
    counter("takeNullOnly", { tag: "effect", call: "call3" }),
    counter("makeUndefOnly", value("Boolean")),
    counter("takeUndefOnly", result("call6")),
    data("pair", value("Boolean")),
    counter("takeEither", result("call8")),
    counter("takeEither", { tag: "effect", call: "call8" }),
  ])
  assert.deepEqual(calls[0]!.result, {
    tag: "union",
    members: [
      { tag: "record", fields: [["ok", { tag: "Boolean" }], ["error", { tag: "String" }]] },
      { tag: "record", fields: [["ok", { tag: "Boolean" }], ["data", { tag: "String" }]] },
    ],
  })
  assert.deepEqual(calls[1]!.result, {
    tag: "union",
    members: [
      { tag: "record", fields: [["kind", { tag: "String" }], ["x", { tag: "Number" }]] },
      { tag: "record", fields: [["kind", { tag: "String" }], ["y", { tag: "String" }]] },
    ],
  })
  assert.deepEqual(await rejected([
    lists("text", eitherArg(value("String"), value("Number"))),
    lists("loose", eitherArg(foreign!, value("String"))),
    lists("loose", eitherArg(value("String"), foreign!)),
  ]), ["text", "loose", "loose"])
  const adapter = await load([
    counter("outcome", value("Boolean")),
    counter("tagged", literal("a")),
    counter("tagged", literal("b")),
    counter("tagged", literal("c")),
    counter("takeEither", eitherArg(value("String"), value("Number"))),
    counter("makeNullOnly", value("Boolean")),
    counter("takeNullOnly", result("call5")),
    counter("takeNullOnly", { tag: "effect", call: "call5" }),
    counter("makeUndefOnly", value("Boolean")),
    counter("takeUndefOnly", result("call8")),
    counter("takeUndefOnly", maybeArg(value("String"))),
  ])
  assert.deepEqual(adapter.call0(false)(), Left({ ok: false, error: "no" }))
  assert.deepEqual(adapter.call0(true)(), Right({ ok: true, data: "yes" }))
  assert.deepEqual(adapter.call1("a")(), Left({ kind: "a", x: 7 }))
  assert.deepEqual(adapter.call2("b")(), Left({ kind: "b", x: 7 }))
  assert.deepEqual(adapter.call3("c")(), Right({ kind: "c", y: "hi" }))
  assert.equal(adapter.call4(Left("hi"))(), "string:hi")
  assert.equal(adapter.call4(Right(42))(), "number:42")
  assert.deepEqual(adapter.call5(false)(), Nothing)
  assert.deepEqual(adapter.call5(true)(), Just("ok"))
  // Round-tripping null-only Maybe preserves null for Nothing.
  assert.equal(adapter.call6(Nothing)(), "is-null")
  assert.equal(adapter.call6(Just("ok"))(), "val:ok")
  assert.equal(adapter.call7(() => Nothing)(), "is-null")
  // Round-tripping undefined-only Maybe preserves undefined for Nothing.
  assert.deepEqual(adapter.call8(false)(), Nothing)
  assert.equal(adapter.call9(Nothing)(), "is-undef")
  assert.equal(adapter.call10(Nothing)(), "is-undef")
  assert.equal(adapter.call10(Just("abc"))(), "val:abc")
})

test("sharp-style default export, literal unions, Buffer/Uint8Array and optional OutputInfo", async t => {
  const env = project(t)
  env.linkNodeTypes()
  const dir = join(env.root, "node_modules", "sharp-like")
  write(join(dir, "package.json"), JSON.stringify({
    name: "sharp-like",
    exports: {
      ".": {
        import: { types: "./dist/index.d.mts", default: "./dist/index.mjs" },
        require: { types: "./dist/index.d.cts", default: "./dist/index.cjs" },
      },
    },
  }))
  // Deliberately incompatible CJS declarations to verify ESM (.d.mts) is chosen.
  write(join(dir, "dist/index.d.cts"), "declare function wrong(): bigint; export = wrong;")
  write(join(dir, "dist/index.cjs"), "module.exports = () => 0n;")
  write(join(dir, "dist/index.d.mts"), `
    /// <reference types="node" />
    export type Channels = 1 | 2 | 3 | 4
    export type CreateChannels = 3 | 4
    export interface FormatEnum { webp: string; png: string; jpeg: string }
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
      toFormat(format: keyof FormatEnum): SharpLike
      toBuffer(options?: { resolveWithObject: false }): Promise<Buffer<ArrayBuffer>>
      toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer<ArrayBuffer>; info: OutputInfo }>
    }
    export interface Options {
      create?: { width: number; height: number; channels: CreateChannels; background: string | Record<string, any> }
    }
    declare function sharpLike(options: Options): SharpLike
    declare function sharpLike(input: Buffer | Uint8Array): SharpLike
    export default sharpLike
    export declare function bytesOrRecord(flag: boolean): Uint8Array | { n: number }
    export declare function badInt8(): Int8Array
    export declare function badBuffer(): ArrayBuffer
    export declare function badView(): DataView
    export declare function badAbv(): NodeJS.ArrayBufferView
  `)
  write(join(dir, "dist/index.mjs"), `
    class Pipeline {
      constructor(opts) { this.opts = opts; this.format = "png" }
      resize(width, height) { this.width = width; this.height = height; return this }
      toFormat(format) { this.format = format; return this }
      async toBuffer(opts) {
        const data = Buffer.from([1, 2, 3, 4])
        if (opts?.resolveWithObject) {
          return {
            data,
            info: { format: this.format, width: this.width, height: this.height, channels: 4, size: data.length, premultiplied: false, extra: "drop" },
          }
        }
        return data
      }
    }
    export default function sharpLike(arg) { return new Pipeline(arg) }
    import { runInNewContext } from "node:vm"
    export function bytesOrRecord(flag) { return flag ? runInNewContext("new Uint8Array([9, 8])") : { n: 7, secret: true } }
  `)
  const sharp = call("sharp-like")
  const create = (channels: number, background: Arg) => sharp("default", record({
    create: record({ width: literal(64), height: literal(64), channels: literal(channels), background }),
  }))
  const pipeline = [
    create(4, literal("rgba(154, 52, 18, 1)")),
    { member: "resize", target: { tag: "result" as const, call: "call0" }, args: [literal(32), literal(32)] },
    { member: "toFormat", target: { tag: "result" as const, call: "call1" }, args: [literal("webp")] },
    { member: "toBuffer", target: { tag: "result" as const, call: "call2" }, args: [record({ resolveWithObject: literal(true) })] },
    { member: "toBuffer", target: { tag: "result" as const, call: "call2" }, args: [] },
    sharp("default", uint8array!),
    sharp("bytesOrRecord", value("Boolean")),
  ]
  const { calls } = await env.accepted(pipeline)
  assert.deepEqual(calls[3]!.result, {
    tag: "promise",
    value: {
      tag: "record",
      fields: [
        ["data", { tag: "Uint8Array" }],
        ["info", {
          tag: "record",
          fields: [
            ["format", { tag: "String" }],
            ["width", { tag: "Number" }],
            ["height", { tag: "Number" }],
            ["channels", { tag: "Number" }],
            ["size", { tag: "Number" }],
            ["premultiplied", { tag: "Boolean" }],
            ["cropOffsetLeft", { tag: "maybe", value: { tag: "Number" } }],
          ],
        }],
      ],
    },
  })
  assert.deepEqual(calls[4]!.result, { tag: "promise", value: { tag: "Uint8Array" } })
  assert.deepEqual(calls[6]!.result, {
    tag: "union",
    members: [{ tag: "Uint8Array" }, { tag: "record", fields: [["n", { tag: "Number" }]] }],
  })
  // Non-Uint8Array views remain opaque handles, never Uint8Array.
  const handles = await env.accepted([sharp("badInt8"), sharp("badBuffer"), sharp("badView"), sharp("badAbv")])
  assert.deepEqual(handles.calls.map(c => c.result), Array(4).fill({ tag: "Opaque" }))
  // Invalid channel literal and unverified Record<string, any> background are rejected.
  assert.deepEqual(await env.rejected([
    create(5, literal("red")),
    create(4, record({ r: literal(154), g: literal(52), b: literal(18), alpha: literal(1) })),
  ]), ["default", "default"])
  // Runtime check: data stays Buffer/Uint8Array, info is copied cleanly, union preserves Uint8Array.
  const adapter = await env.load(pipeline)
  const img = adapter.call0({ create: { width: 64, height: 64, channels: 4, background: "rgba(154, 52, 18, 1)" } })()
  const resized = adapter.call1(img)(32)(32)()
  const formatted = adapter.call2(resized)("webp")()
  const resolved = await adapter.call3(formatted)({ resolveWithObject: true })()
  assert.ok(resolved.data instanceof Uint8Array)
  assert.deepEqual(resolved.info, { format: "webp", width: 32, height: 32, channels: 4, size: 4, premultiplied: false, cropOffsetLeft: Nothing })
  assert.ok((await adapter.call4(formatted)()) instanceof Uint8Array)
  const u8 = adapter.call6(true)()
  assert.equal(u8.tag, "Left")
  assert.equal(Object.prototype.toString.call(u8.value), "[object Uint8Array]")
  assert.deepEqual([...u8.value], [9, 8])
  assert.deepEqual(adapter.call6(false)(), Right({ n: 7 }))
})

test("node:crypto built-in functions check against @types/node and execute", async t => {
  const env = project(t)
  env.linkNodeTypes()
  const crypto = call("node:crypto")
  const pipeline = [
    crypto("createHash", literal("sha256")),
    { member: "update", target: { tag: "result" as const, call: "call0" }, args: [value("String")] },
    { member: "digest", target: { tag: "result" as const, call: "call1" }, args: [literal("hex")] },
    crypto("randomBytes", literal(32)),
    { member: "toString", target: { tag: "result" as const, call: "call3" }, args: [literal("hex")] },
    crypto("randomInt", literal(0), literal(1000000)),
    crypto("timingSafeEqual", uint8array!, result("call3")),
  ]
  const { calls } = await env.accepted(pipeline)
  assert.deepEqual(calls.map(c => c.result), [
    { tag: "Opaque" },
    { tag: "Opaque" },
    { tag: "String" },
    { tag: "Uint8Array" },
    { tag: "String" },
    { tag: "Number" },
    { tag: "Boolean" },
  ])
  const adapter = await env.load(pipeline)
  const hash = adapter.call0("sha256")()
  adapter.call1(hash)("hello")()
  assert.equal(adapter.call2(hash)("hex")(), "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
  const buf = adapter.call3(32)()
  assert.ok(buf instanceof Uint8Array)
  assert.equal(adapter.call4(buf)("hex")().length, 64)
  const n = adapter.call5(0)(1000000)()
  assert.ok(n >= 0 && n < 1000000)
  assert.equal(adapter.call6(new Uint8Array(buf))(buf)(), true)
})

test("arrays and settled values are copied both ways", async t => {
  const adapter = await project(t).load([
    lists("rows"),
    lists("change", array(record({ id: value("Number"), tags: array(value("String")) }))),
    lists("either", value("Boolean")),
    lists("batch", array(record({ sql: value("String"), args: array(foreign!) })), literal("write")),
    lists("wait", nothing!),
    lists("waitRow", promise(record({ tags: array(value("String")) }))),
    lists("join", items(value("String"), value("String"))),
  ])
  const rows = adapter.call0()
  assert.deepEqual(rows, [{ id: 1, tags: ["a"] }])
  assert.equal(adapter.call1(rows)(), 2)
  assert.deepEqual(rows, [{ id: 1, tags: ["a"] }])
  assert.deepEqual(adapter.call0(), rows)
  assert.deepEqual(adapter.call2(true)(), Left("text"))
  assert.deepEqual(adapter.call2(false)(), Right(["list"]))
  const arg = new Date(0)
  const { items: sent, mode } = await adapter.call3([{ sql: "a", args: [1, arg] }])("write")()
  assert.deepEqual([sent[0].sql, mode], ["a", "write"])
  assert.equal(sent[0].args[1], arg)
  assert.equal(adapter.call4(Promise.resolve())(), undefined)
  const tags = ["a"]
  assert.equal(await adapter.call5(Promise.resolve({ tags }))(), 2)
  assert.deepEqual(tags, ["a"])
  assert.equal(adapter.call6(["x", "y"])(), "x,y")
})

test("property-chain and bare value reads check against TypeScript and copy records", async t => {
  const env = project(t)
  env.linkNodeTypes()
  env.pkg("meta", `
    declare function sharp(): { ok: boolean }
    declare namespace sharp {
      const versions: { sharp: string; vips: string; glib?: string }
      const special: { "a-b": number; "class": boolean; "__proto__": string }
      const maybe: { nested: string } | undefined
      const loose: any
      const big: bigint
      const nothing: null
      const service: { ping(name: string): string }
    }
    export default sharp
    export declare const version: string
    export declare const config: { mode: "fast" | "slow"; retries: number }
    export declare const anyExport: any
    export declare function usePadding(n: number): number
  `, `
    let reads = 0
    function sharp() { return { ok: true } }
    sharp.versions = { sharp: "0.35.6", vips: "8.17.0", secret: true }
    sharp.special = { "a-b": 42, "class": true, ["__proto__"]: "safe" }
    sharp.service = { ping(name) { reads++; return "pong:" + name + ":" + reads } }
    export default sharp
    export const version = "1.2.3"
    export const config = { mode: "fast", retries: 3, hidden: "nope" }
    export const anyExport = { raw: 1 }
    export const usePadding = n => n + 1
  `)
  const read = (specifier: string) => (member: string, ...path: string[]): CallSpec =>
    ({ kind: "read", member, path, target: { tag: "package", specifier } })
  const metaRead = read("meta")
  const metaCall = call("meta")
  const cryptoRead = read("node:crypto")

  const batch: CallSpec[] = [
    metaRead("default", "versions", "sharp"),
    metaRead("default", "versions"),
    metaRead("default", "versions", "glib"),
    metaRead("default", "special", "a-b"),
    metaRead("default", "special", "class"),
    metaRead("default", "special", "__proto__"),
    metaRead("version"),
    metaRead("config"),
    metaRead("anyExport"),
    metaRead("default", "service"),
    { member: "ping", target: { tag: "result", call: "call9" }, args: [literal("world")] },
    cryptoRead("constants", "RSA_PKCS1_PADDING"),
    metaCall("usePadding", { tag: "effect", call: "call11" }),
  ]
  const { calls } = await env.accepted(batch)
  assert.deepEqual(calls.map(c => c.result), [
    { tag: "String" },
    {
      tag: "record",
      fields: [
        ["sharp", { tag: "String" }],
        ["vips", { tag: "String" }],
        ["glib", { tag: "maybe", value: { tag: "String" } }],
      ],
    },
    { tag: "maybe", value: { tag: "String" } },
    { tag: "Number" },
    { tag: "Boolean" },
    { tag: "String" },
    { tag: "String" },
    { tag: "record", fields: [["mode", { tag: "String" }], ["retries", { tag: "Number" }]] },
    { tag: "Foreign" },
    { tag: "Opaque" },
    { tag: "String" },
    { tag: "Number" },
    { tag: "Number" },
  ])
  const adapter = await env.load(batch)
  assert.equal(adapter.call0(), "0.35.6")
  // Records are copied without undeclared fields.
  const versions = adapter.call1()
  assert.deepEqual(versions, { sharp: "0.35.6", vips: "8.17.0", glib: Nothing })
  versions.sharp = "mutated"
  assert.equal(adapter.call1().sharp, "0.35.6")
  assert.deepEqual(adapter.call2(), Nothing)
  assert.equal(adapter.call3(), 42)
  assert.equal(adapter.call4(), true)
  assert.equal(adapter.call5(), "safe")
  assert.equal(adapter.call6(), "1.2.3")
  assert.deepEqual(adapter.call7(), { mode: "fast", retries: 3 })
  const svc = adapter.call9()
  assert.equal(adapter.call10(svc)("world")(), "pong:world:1")
  const rsa = adapter.call11()
  assert.equal(typeof rsa, "number")
  assert.equal(adapter.call12(adapter.call11)(), rsa + 1)

  // Missing properties, missing exports, nullable intermediates, any receivers, and unsupported leaf types fail.
  assert.deepEqual(await env.rejected([
    metaRead("default", "versions", "missing"),
    metaRead("nope"),
    metaRead("default", "maybe", "nested"),
    metaRead("default", "loose", "nested"),
    metaRead("anyExport", "nested"),
    metaRead("default", "big"),
    metaRead("default", "nothing"),
  ]), ["default", "nope", "default", "default", "anyExport", "default", "default"])
})
