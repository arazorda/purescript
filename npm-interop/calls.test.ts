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
    export declare function named(x: { value: string }): string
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
const [foreign, nothing]: Arg[] = [{ tag: "foreign" }, { tag: "promise", value: null }]
const items = (...items: Arg[]): Arg => ({ tag: "items", items })
const array = (item: Arg): Arg => ({ tag: "array", item })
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
    data("maybe"),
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
  const after = async (first: Omit<Call, "binding">, ...then: Omit<Call, "binding">[]) => {
    for (const call of then) await assert.rejects(accepted([first, call]), /any/, call.member)
  }
  const method = (member: string): Omit<Call, "binding"> => ({ member, target: { tag: "result", call: "call0" }, args: [] })
  await after(lists("vague"), lists("text", result("call0")), lists("join", result("call0")), lists("text", { tag: "effect", call: "call0" }),
    lists("join", items(result("call0"))), method("anything"))
  await after(lists("anys"), lists("join", result("call0")))
  await after(data("hidden"), lists("waitText", result("call0")))
  await after(lists("bag"), lists("named", result("call0")), method("value"))
  await after(lists("split", literal("ab")), lists("loose", result("call0")))
  assert.deepEqual(await rejected([lists("anything"), lists("waitAny", promise(value("String")))]), ["anything", "waitAny"])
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
  assert.equal(adapter.call2(true)(), "text")
  assert.deepEqual(adapter.call2(false)(), ["list"])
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
