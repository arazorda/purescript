import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { pathToFileURL } from "node:url"
import { checkBatch, type Arg, type BatchError, type CallBatchResult } from "./checker.ts"

const worker = join(import.meta.dirname, "worker.ts")

function write(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, text)
}

// A consumer project with the pinned marked and a fixture whose calls can be
// observed. Output directories do not exist until the adapter is written.
function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "purs-npm-calls-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, "node_modules"))
  symlinkSync(join(import.meta.dirname, "node_modules", "marked"), join(root, "node_modules", "marked"), "dir")
  const fixture = join(root, "node_modules", "fixture")
  write(join(fixture, "package.json"), JSON.stringify({
    name: "fixture", type: "module", exports: { ".": { types: "./index.d.ts", default: "./index.js" } },
  }))
  write(join(fixture, "index.js"), `
    export const log = []
    export function configure(options) {
      log.push({ ...options })
      const keys = Object.keys(options).join(",")
      options.mutated = true
      return keys
    }
    export function either(flag) { return flag ? Promise.resolve("later") : "now" }
    export function pair(flag) { return flag ? "one" : 1 }
    export function keys(options) { return JSON.stringify(Object.getOwnPropertyNames(options)) }
    export function nested(options) { return options.inner.on }
    export function same(x) { return x }
    export function count() { log.push("count"); return log.length }
    export function scale(n) { return n * 1.5 }
  `)
  write(join(fixture, "index.d.ts"), `
    export declare const log: unknown[]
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
    export declare function nothing(): void
    export declare function object(): { a: string }
    export declare function loose(x: any): string
    export declare function bag(options: { [key: string]: any }): string
    export declare function free<T>(): T
    export declare function vague(): any
    export declare function hidden(): Promise<any>
    export declare function big(): bigint
    type Loop = string | Promise<Loop>
    export declare function recursive(): Loop
  `)
  const output = join(root, "output", "Main")
  return {
    root,
    output,
    check: (calls: { specifier?: string, name: string, args: Arg[] }[]) =>
      checkBatch(output, { calls: calls.map(call => ({ specifier: "fixture", ...call })) }),
    async load(result: CallBatchResult) {
      assert.ok("js" in result, JSON.stringify(result))
      const file = join(output, `foreign-${Math.random().toString(36).slice(2)}.mjs`)
      write(file, result.js)
      return import(pathToFileURL(file).href)
    },
    fixture: () => import(pathToFileURL(join(fixture, "index.js")).href),
  }
}

const literal = (value: boolean | string | number) => ({ literal: value })
const record = (fields: Record<string, Arg>) => ({ record: fields })
const errorsAt = (result: CallBatchResult, index: number) => {
  assert.ok("errors" in result, JSON.stringify(result))
  return result.errors.filter((e: BatchError) => e.index === index).map(e => e.message).join("\n")
}

test("infers marked.parse from the async option and runs each call when its effect runs", async t => {
  const { check, load } = project(t)
  const parse = (...rest: Arg[]) => ({ specifier: "marked", name: "parse", args: ["String", ...rest] })
  const result = check([
    parse(record({ async: literal(false) })),
    parse(record({ async: literal(true) })),
    parse(record({ async: "Boolean" })),
    parse(),
    parse(record({ async: literal(false), gfm: "Boolean" })),
  ])
  assert.ok("results" in result, JSON.stringify(result))
  const sync = "String"
  const dynamic = { union: ["String", { promise: "String" }] }
  assert.deepEqual(result.results, [sync, { promise: "String" }, dynamic, dynamic, sync])

  const adapter = await load(result)
  assert.deepEqual(Object.keys(adapter).sort(), ["$npmCall0", "$npmCall1", "$npmCall2", "$npmCall3", "$npmCall4"])
  const html = "<h1>hi</h1>\n"
  assert.equal(adapter.$npmCall0("# hi")({ async: false })(), html)
  const later = adapter.$npmCall1("# hi")({ async: true })()
  assert.ok(later instanceof Promise)
  assert.equal(await later, html)
  assert.equal(adapter.$npmCall2("# hi")({ async: false })(), html)
  assert.equal(await adapter.$npmCall2("# hi")({ async: true })(), html)
  assert.equal(adapter.$npmCall3("# hi")(), html)
  assert.equal(adapter.$npmCall4("a\nb")({ async: false, gfm: true })(), "<p>a\nb</p>\n")
})

test("reports wrong types, excess fields and missing arguments of marked.parse by call", t => {
  const { check } = project(t)
  const result = check([
    { specifier: "marked", name: "parse", args: ["String", record({ async: literal(false) })] },
    { specifier: "marked", name: "parse", args: ["Int"] },
    { specifier: "marked", name: "parse", args: ["String", record({ async: literal("no") })] },
    { specifier: "marked", name: "parse", args: ["String", record({ async: literal(false), bogus: literal(1) })] },
    { specifier: "marked", name: "parse", args: [] },
    { specifier: "marked", name: "parse", args: ["String", record({ async: "String" })] },
    { specifier: "marked", name: "absent", args: [] },
  ])
  assert.equal(errorsAt(result, 0), "")
  assert.match(errorsAt(result, 1), /^TS2345:.*'number'.*'string'/)
  assert.match(errorsAt(result, 2), /^TS2769:[^]*'string' is not assignable to type 'false'/)
  assert.match(errorsAt(result, 3), /^TS2769:[^]*'bogus' does not exist/)
  assert.match(errorsAt(result, 4), /^TS2554:/)
  assert.match(errorsAt(result, 5), /^TS2769:/)
  assert.match(errorsAt(result, 6), /^TS2305:.*absent/)
})

test("selects overloads and literal types from literal arguments", t => {
  const { check } = project(t)
  const result = check([
    { name: "configure", args: [record({ mode: literal("a") })] },
    { name: "configure", args: [record({ mode: "String" })] },
    { name: "configure", args: [record({ mode: literal("c") })] },
    { name: "configure", args: [record({})] },
    { name: "configure", args: [record({ mode: literal("b"), size: literal(2), label: "String" })] },
  ])
  assert.equal(errorsAt(result, 0), "")
  assert.match(errorsAt(result, 1), /^TS2322:.*'string'.*'"a" \| "b"'/)
  assert.match(errorsAt(result, 2), /^TS2322:.*'"c"'/)
  assert.match(errorsAt(result, 3), /^TS2345:[^]*'mode' is missing/)
  assert.equal(errorsAt(result, 4), "")
})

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
    { name: "nothing", args: [] },
    { name: "object", args: [] },
    { name: "loose", args: ["Int"] },
    { name: "bag", args: [record({ anything: literal(1) })] },
    { name: "free", args: [] },
    { name: "vague", args: [] },
    { name: "hidden", args: [] },
    { name: "big", args: [] },
    { name: "count", args: ["Array Int"] },
    { name: "recursive", args: [] },
  ])
  assert.match(errorsAt(result, 0), /at most two/)
  assert.match(errorsAt(result, 1), /'undefined'.*in 'string \| undefined'/)
  assert.match(errorsAt(result, 2), /result type 'void'/)
  assert.match(errorsAt(result, 3), /result type '\{ a: string; \}'/)
  assert.match(errorsAt(result, 4), /argument 1: the declaration accepts any/)
  assert.match(errorsAt(result, 5), /field "anything" of argument 1: the declaration accepts any/)
  assert.match(errorsAt(result, 6), /result type 'unknown'/)
  assert.match(errorsAt(result, 7), /untyped result \(any\)/)
  assert.match(errorsAt(result, 8), /untyped result \(any\) in 'Promise<any>'/)
  assert.match(errorsAt(result, 9), /result type 'bigint'/)
  assert.match(errorsAt(result, 10), /argument 1 type 'Array Int'/)
  assert.match(errorsAt(result, 11), /recursive result type/)
})

test("delays every call, rebuilds records and never shares them with the library", async t => {
  const { check, load, fixture } = project(t)
  const result = check([
    { name: "configure", args: [record({ mode: literal("a"), label: "String" })] },
    { name: "count", args: [] },
  ])
  const adapter = await load(result)
  const { log } = await fixture()
  const options = { mode: "a", label: "x", extra: "not checked" }
  const action = adapter.$npmCall0(options)
  assert.equal(log.length, 0)
  assert.equal(action(), "mode,label")
  assert.equal(action(), "mode,label")
  assert.deepEqual(log, [{ mode: "a", label: "x" }, { mode: "a", label: "x" }])
  assert.deepEqual(options, { mode: "a", label: "x", extra: "not checked" })
  // A literal is passed as checked, whatever value arrives at runtime.
  assert.equal(adapter.$npmCall0({ mode: "b", label: "y" })(), "mode,label")
  assert.deepEqual(log.at(-1), { mode: "a", label: "y" })
  assert.equal(typeof adapter.$npmCall1, "function")
  assert.equal(adapter.$npmCall1(), 4)
  assert.equal(adapter.$npmCall1(), 5)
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

test("emits imports and calls in one module and labels errors by kind", async t => {
  const { output, load } = project(t)
  const imports = [{ specifier: "fixture", name: "count", args: [], result: "Number" }]
  const calls = [
    { specifier: "fixture", name: "count", args: [] },
    { specifier: "fixture", name: "same", args: ["String"] },
  ]
  const result = checkBatch(output, { imports, calls })
  const adapter = await load(result)
  assert.deepEqual(Object.keys(adapter).sort(), ["$npmCall0", "$npmCall1", "count"])
  assert.equal(adapter.$npmCall1("x")(), "x")
  const failed = checkBatch(output, { imports: [{ ...imports[0]!, result: "String" }], calls: [calls[0]!, { ...calls[1]!, args: [] }] })
  assert.ok("errors" in failed)
  assert.deepEqual(failed.errors.map(e => [e.kind, e.index]), [["import", 0], ["call", 1]])
})

function run(request: unknown) {
  const input = typeof request === "string" ? request : JSON.stringify(request)
  return spawnSync(process.execPath, [worker], { input, cwd: tmpdir(), encoding: "utf8" })
}

test("speaks the call protocol over stdin and stdout", async t => {
  const { output, load } = project(t)
  const ok = run({ directory: output, calls: [
    { specifier: "marked", name: "parse", args: ["String", { record: { async: { literal: false } } }] },
  ] })
  assert.equal(ok.status, 0, ok.stderr)
  const success = JSON.parse(ok.stdout)
  assert.deepEqual(success.results, ["String"])
  assert.equal((await load(success)).$npmCall0("*a*")({ async: false })(), "<p><em>a</em></p>\n")

  const bad = run({ directory: output, calls: [
    { specifier: "marked", name: "parse", args: ["String", { record: { async: { literal: false }, bogus: "Int" } }] },
  ] })
  assert.equal(bad.status, 0, bad.stderr)
  const { errors } = JSON.parse(bad.stdout)
  assert.deepEqual(errors.map((e: BatchError) => Object.keys(e)), [["index", "message"]])

  const empty = run({ directory: output, calls: [] })
  assert.deepEqual(JSON.parse(empty.stdout).results, [])

  for (const request of [
    { directory: output, calls: {} },
    { directory: output, calls: [{ specifier: "marked", name: "parse" }] },
    { directory: output, calls: [{ specifier: "marked", name: "parse", args: [{ literal: null }] }] },
    { directory: output, calls: [{ specifier: "marked", name: "parse", args: [{ record: [] }] }] },
    { directory: output, calls: [{ specifier: "marked", name: "parse", args: [{ literal: 1, record: {} }] }] },
    { directory: output, calls: [{ specifier: "marked", name: "parse", args: [1] }] },
  ]) {
    const child = run(request)
    assert.equal(child.status, 2, JSON.stringify(request))
    assert.equal(child.stdout, "")
    assert.match(child.stderr, /Malformed request/)
  }
})
