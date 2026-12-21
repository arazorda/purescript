import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { pathToFileURL } from "node:url"
import { NpmProject } from "./project.ts"
import { checkBatch, type Arg, type DataArg, type Callback, type CallRequest, type CallBatchResult } from "./checker.ts"

function write(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, text)
}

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
    export declare function configure(options: { mode: "a" | "b"; size?: number; label?: string }): string
    export declare function either(flag: boolean): Promise<string> | string
    export declare function pair(flag: boolean): string | number
    export declare function keys(options: { "__proto__"?: string; "a-b"?: string; "x\\"y"?: string }): string
    export declare function nested(options: { inner: { on: boolean } }): boolean
    export declare function same<T>(x: T): T
    export declare function count(): number
    export declare function scale(n: 1 | 2 | number): number
    export declare function many(flag: boolean): string | number | boolean
    export declare function maybe(): string | undefined
    export declare function loose(x: any): string
    export declare function bag(options: { [key: string]: any }): string
    export declare function free<T>(): T
    export declare function vague(): any
    export declare function hidden(): Promise<any>
    export declare function big(): bigint
    type Loop = string | Promise<Loop>
    export declare function recursive(): Loop
  `, `export function keys(options) { return JSON.stringify(Object.getOwnPropertyNames(options)) }`)
  pkg("counter", `
    export declare class Counter {
      #private
      next(by: number): number
    }
    export declare function counter(label: string): Counter
    export declare function same<T>(x: T): T
    export declare function wrap<T>(value: T): { value: T }
    export declare function either(flag: boolean): Counter | string
    export declare function maybe(): { name: string; age?: number }
    export declare function open(): Record<string, string>
    export declare function empty(): {}
    export declare function nested(): { inner: Counter }
    export declare function items(): string[]
    export declare function pending(): Promise<Counter>
    export declare function loose(x: any): string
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
    export function items() { return ["a"] }
    export function shapes(flag) { return flag ? { a: 1 } : { b: "2" } }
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
  const project = new NpmProject()
  return {
    check: (calls: (CallRequest | { name: string, args: Arg[] })[]) =>
      checkBatch(output, { calls: calls.map(call => "receiver" in call || "specifier" in call
        ? call : { specifier: "fixture", ...call }) }, project),
    async load(result: CallBatchResult) {
      assert.ok("js" in result, JSON.stringify(result))
      const file = join(output, "foreign.mjs")
      write(file, result.js)
      return import(pathToFileURL(file).href)
    },
  }
}

const literal = (value: boolean | string | number) => ({ literal: value })
const record = (fields: Record<string, DataArg>) => ({ record: fields })
const errorsAt = (result: CallBatchResult, index: number) => {
  assert.ok("errors" in result, JSON.stringify(result))
  return result.errors.filter(e => e.index === index).map(e => e.message).join("\n")
}

test("normalizes results with plain values before promises", t => {
  const { check } = project(t)
  const result = check([
    { name: "either", args: ["Boolean"] },
    { name: "pair", args: [literal(true)] },
    { name: "same", args: ["String"] },
    { name: "same", args: [literal(3)] },
    { name: "nested", args: [record({ inner: record({ on: "Boolean" }) })] },
    { name: "scale", args: ["Int"] },
    { name: "count", args: [] },
  ])
  assert.ok("results" in result, JSON.stringify(result))
  assert.deepEqual(result.results, [
    { union: ["String", { promise: "String" }] },
    { union: ["String", "Number"] },
    "String",
    "Number",
    "Boolean",
    "Number",
    "Number",
  ])
})

test("rejects any, unknown and results PureScript cannot represent", t => {
  const { check } = project(t)
  const result = check([
    { name: "many", args: ["Boolean"] },
    { name: "maybe", args: [] },
    { name: "loose", args: ["Int"] },
    { name: "bag", args: [record({ anything: literal(1) })] },
    { name: "free", args: [] },
    { name: "vague", args: [] },
    { name: "hidden", args: [] },
    { name: "big", args: [] },
    { name: "recursive", args: [] },
  ])
  assert.match(errorsAt(result, 0), /at most two/)
  assert.match(errorsAt(result, 1), /'undefined'.*in 'string \| undefined'/)
  assert.match(errorsAt(result, 2), /argument 1: the declaration accepts any/)
  assert.match(errorsAt(result, 3), /field "anything" of argument 1: the declaration accepts any/)
  assert.match(errorsAt(result, 4), /result type 'unknown'/)
  assert.match(errorsAt(result, 5), /untyped result \(any\)/)
  assert.match(errorsAt(result, 6), /untyped result \(any\) in 'Promise<any>'/)
  assert.match(errorsAt(result, 7), /result type 'bigint'/)
  assert.match(errorsAt(result, 8), /recursive result type/)
})

test("cannot inject code through names, specifiers or record keys", async t => {
  const { check, load } = project(t)
  const bad = check([
    { name: "count } from 'node:fs'; export { x as count", args: [] },
    { specifier: "data:text/javascript,export const count = () => 1", name: "count", args: [] },
    { specifier: "node:process", name: "cwd", args: [] },
    { name: "default", args: [] },
  ])
  assert.ok("errors" in bad)
  assert.deepEqual([...new Set(bad.errors.map(e => e.index))], [0, 1, 2, 3])
  const keys = check([
    { name: "keys", args: [record({ ["__proto__"]: "String", "a-b": literal("}); throw 1; ({"), "x\"y": "String" })] },
  ])
  const adapter = await load(keys)
  const value = adapter.$npmCall0({ ["__proto__"]: "p", "x\"y": "q" })()
  assert.deepEqual(JSON.parse(value).sort(), ["__proto__", "a-b", "x\"y"])
  // An own '__proto__' field is a field, not a prototype, and is still checked.
  const proto = check([{ name: "count", args: [record({ ["__proto__"]: literal(1) })] }])
  assert.match(errorsAt(proto, 0), /^TS2554:/)
  const excess = check([{ name: "configure", args: [record({ mode: literal("a"), ["__proto__"]: literal(1) })] }])
  assert.match(errorsAt(excess, 0), /__proto__/)
})

test("never lets an opaque value or an unsafe type leak into data", t => {
  const { check } = project(t)
  const result = check([
    { specifier: "counter", name: "counter", args: ["String"] },
    { specifier: "counter", name: "wrap", args: [{ ref: 0 }] },
    { specifier: "counter", name: "nested", args: [] },
    { specifier: "counter", name: "pending", args: [] },
    { specifier: "counter", name: "either", args: ["Boolean"] },
    { specifier: "counter", name: "maybe", args: [] },
    { specifier: "counter", name: "open", args: [] },
    { specifier: "counter", name: "empty", args: [] },
    { specifier: "counter", name: "loose", args: [{ ref: 0 }] },
    { specifier: "counter", name: "shapesLater", args: ["Boolean"] },
    { specifier: "counter", name: "wrap", args: ["String"] },
    { specifier: "counter", name: "items", args: [] },
    { specifier: "counter", name: "mixed", args: ["Boolean"] },
  ])
  assert.equal(errorsAt(result, 0), "")
  assert.match(errorsAt(result, 1), /library object 'Counter' inside a result.*field 'value'/)
  assert.match(errorsAt(result, 2), /library object 'Counter'.*field 'inner'/)
  assert.match(errorsAt(result, 3), /library object 'Counter'.*in 'Promise<Counter>'/)
  assert.match(errorsAt(result, 4), /library object 'Counter'.*in 'string \| Counter'/)
  assert.match(errorsAt(result, 5), /optional field 'age'/)
  assert.match(errorsAt(result, 6), /index signature/)
  assert.match(errorsAt(result, 7), /no fields/)
  assert.match(errorsAt(result, 8), /argument 1: the declaration accepts any/)
  assert.match(errorsAt(result, 9), /cannot be told apart.*in 'Promise</)
  assert.equal(errorsAt(result, 10), "")
  assert.equal(errorsAt(result, 11), "")
  assert.equal(errorsAt(result, 12), "")
})

test("copies a record inside a union only when it is the record", async t => {
  const { check, load } = project(t)
  const result = check([
    { specifier: "counter", name: "mixed", args: ["Boolean"] },
    { specifier: "counter", name: "items", args: [] },
    // Two records cannot be told apart, so the call's result stays whole.
    { specifier: "counter", name: "shapes", args: ["Boolean"] },
  ])
  assert.ok("results" in result, JSON.stringify(result))
  assert.deepEqual(result.results, [{ union: ["String", { record: { n: "Number" } }] }, { opaque: 1 }, { opaque: 2 }])
  const adapter = await load(result)
  assert.deepEqual(adapter.$npmCall0(true)(), { n: 1 })
  assert.equal(adapter.$npmCall0(false)(), "text")
})

test("does not repeat a failure in the calls that depend on it", t => {
  const { check } = project(t)
  const result = check([
    { specifier: "counter", name: "absent", args: [] },
    { receiver: 0, name: "next", args: ["Int"] },
    { specifier: "counter", name: "same", args: [{ invoke: 1 }] },
    { specifier: "counter", name: "counter", args: ["String"] },
    { receiver: 3, name: "next", args: ["String"] },
  ])
  assert.ok("errors" in result)
  assert.deepEqual([...new Set(result.errors.map(e => e.index))], [0, 4])
})

const callback = (args: Callback["args"], result: Callback["result"], effect: boolean): Arg =>
  ({ callback: { args, result, effect } })
const call = (name: string, ...args: Arg[]): CallRequest => ({ specifier: "hooks", name, args })

test("checks callback inputs, results and annotations against the library", t => {
  const { check } = project(t)
  const result = check([
    call("choose", callback([null], "Boolean", false)),
    call("optional", callback([null], "Unit", true)),
    call("rest", callback([null], "Unit", true)),
    call("loose", callback([null], "Unit", true)),
    call("opaque", callback([null], "Unit", true)),
    call("mystery", callback([null], "Unit", true)),
    call("maybe", callback(["String"], "Unit", true)),
    call("untyped", callback([null], "Unit", true)),
    call("format", callback([null], "Number", false)),
    call("each", "String", callback(["Number", null], "Unit", true)),
    call("ignore", callback([null], "Number", false)),
    call("free", callback([null], { param: 0 }, false)),
    call("twice", callback([null], "Unit", true)),
    call("each", "String", callback(["String", null, null], "Unit", true)),
  ])
  assert.equal(errorsAt(result, 0), "")
  assert.match(errorsAt(result, 1), /Input 1 of the callback in argument 1 is optional/)
  assert.match(errorsAt(result, 2), /rest parameter/)
  assert.match(errorsAt(result, 3), /library passes any/)
  assert.match(errorsAt(result, 4), /unsupported type '\{ a: string; \}'/)
  assert.match(errorsAt(result, 5), /unsupported type 'unknown'/)
  assert.match(errorsAt(result, 6), /^TS2345:[^]*'string \| undefined'.*'string'/)
  // An any-typed parameter gives the callback no input types at all.
  assert.match(errorsAt(result, 7), /^TS7006:.*'x0'.*any/)
  assert.match(errorsAt(result, 8), /^TS2322:[^]*'number'.*'string'/)
  assert.match(errorsAt(result, 9), /^TS2345:[^]*'string'.*'number'/)
  // A library that ignores the result accepts any value.
  assert.equal(errorsAt(result, 10), "")
  assert.match(errorsAt(result, 11), /unsupported type 'unknown'/)
  assert.match(errorsAt(result, 12), /^TS2345:/)
  assert.match(errorsAt(result, 13), /^TS7006:|^TS2345:/)
})

test("a promise from another realm keeps its branch and copies its resolved record", async t => {
  const { check, load } = project(t)
  const adapter = await load(check([{ specifier: "counter", name: "remote", args: ["Boolean"] }]))
  assert.deepEqual(await adapter.$npmCall0(true)(), { n: 2 })
  assert.deepEqual(adapter.$npmCall0(false)(), { n: 3 })
})
