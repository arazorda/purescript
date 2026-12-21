import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { pathToFileURL } from "node:url"
import { check } from "./checker.ts"
import { NpmProject } from "./project.ts"
import type { Arg, Call, Output, Primitive } from "./protocol.ts"

function write(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, text)
}

const call = (specifier: string) => (member: string, ...args: Arg[]): Omit<Call, "binding"> =>
  ({ member, target: { tag: "package", specifier }, args })
const [data, counter, hooks] = [call("fixture"), call("counter"), call("hooks")]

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
    export declare function wrap<T>(value: T): { value: T }
    export declare function either(flag: boolean): Counter | string
    export declare function maybe(): { name: string; age?: number }
    export declare function open(): Record<string, string>
    export declare function empty(): {}
    export declare function nested(): { inner: Counter }
    export declare function items(): string[] & { first: string }
    export declare function pending(): Promise<Counter>
    export declare function shapes(flag: boolean): { a: number } | { b: string }
    export declare function remote(flag: boolean): Promise<{ n: number }> | { n: number }
    export declare function mixed(flag: boolean): { n: number } | string
    export declare function shapesLater(flag: boolean): Promise<{ a: number } | { b: string }>
  `, `
    import { runInNewContext } from "node:vm"
    export function remote(flag) {
      return flag ? runInNewContext("Promise.resolve({ n: 2, extra: true })") : { n: 3, extra: true }
    }
    export function mixed(flag) { return flag ? { n: 1 } : "text" }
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
  const output = join(root, "output", "Main")
  const npm = new NpmProject()
  const run = (calls: Omit<Call, "binding">[]) => check(npm, output, calls.map((call, i) => ({ binding: `call${i}`, ...call })))
  async function accepted(calls: Omit<Call, "binding">[]) {
    const outcome = await run(calls)
    assert.ok("response" in outcome, JSON.stringify(outcome))
    return outcome.response
  }
  return {
    accepted,
    // Check each call alone, since a type error hides any later problems.
    async rejected(calls: Omit<Call, "binding">[]) {
      const outcomes = await Promise.all(calls.map(call => run([call])))
      return calls.flatMap(({ member }, i) => "response" in outcomes[i]! ? [] : [member])
    },
    async load(calls: Omit<Call, "binding">[]) {
      const file = join(output, "foreign.mjs")
      write(file, (await accepted(calls)).js)
      return import(pathToFileURL(file).href)
    },
  }
}

const value = (type: Primitive): Arg => ({ tag: "value", type })
const literal = (value: boolean | string | number): Arg => ({ tag: "literal", value })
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

test("rejects any, unknown and results PureScript cannot represent", async t => {
  const calls = [
    data("many", value("Boolean")),
    data("maybe"),
    data("loose", value("Int")),
    data("bag", record({ anything: literal(1) })),
    data("free"),
    data("vague"),
    data("hidden"),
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
    counter("nested"),
    counter("pending"),
    counter("either", value("Boolean")),
    counter("maybe"),
    counter("open"),
    counter("empty"),
    counter("shapesLater", value("Boolean")),
    counter("wrap", value("String")),
  ]), ["nested", "pending", "either", "maybe", "open", "empty", "shapesLater"])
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
  assert.deepEqual(adapter.call0(true)(), { n: 1 })
  assert.equal(adapter.call0(false)(), "text")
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
  assert.deepEqual(await adapter.call0(true)(), { n: 2 })
  assert.deepEqual(adapter.call0(false)(), { n: 3 })
})

test("an ambient declaration cannot supply a missing runtime package", async t => {
  const { accepted } = project(t)
  await assert.rejects(accepted([data("scale", value("Int")), call("phantom")("read")]), /phantom.*cannot resolve/i)
})
