import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { pathToFileURL } from "node:url"
import { checkBatch, type BatchError, type CallBatchResult, type CallRequest } from "./checker.ts"

const worker = join(import.meta.dirname, "worker.ts")

function write(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, text)
}

// A consumer project with the pinned zod and a stateful fixture. Every
// observable effect of the fixture is counted in 'events'.
function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "purs-npm-refs-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, "node_modules"))
  symlinkSync(join(import.meta.dirname, "node_modules", "zod"), join(root, "node_modules", "zod"), "dir")
  const fixture = join(root, "node_modules", "counter")
  write(join(fixture, "package.json"), JSON.stringify({
    name: "counter", type: "module", exports: { ".": { types: "./index.d.ts", default: "./index.js" } },
  }))
  write(join(fixture, "index.js"), `
    export const events = []
    const shared = { count: 0, label: "shared", hidden: "not in the type" }
    export class Counter {
      #count = 0
      constructor(label) { this.label = label; events.push("new " + label) }
      next(by) { this.#count += by; events.push(this.label + " next"); return this.#count }
      name() { return this.label }
      snapshot() { shared.count = this.#count; shared.label = this.label; return shared }
      later() { return Promise.resolve({ count: this.#count }) }
    }
    export function counter(label) { return new Counter(label) }
    export function total(options) { events.push("total"); return options.counter.next(0) * options.by }
    export function same(x) { return x }
    export function wrap(value) { return { value } }
    export function either(flag) { return flag ? new Counter("either") : "none" }
    export function maybe() { return { name: "x" } }
    export function open() { return {} }
    export function empty() { return {} }
    export function nested() { return { inner: new Counter("inner") } }
    export function items() { return ["a"] }
    export function pending() { return Promise.resolve(new Counter("pending")) }
    export function loose(x) { return x }
    export function shapes(flag) { return flag ? { a: 1 } : { b: "2" } }
    export function mixed(flag) { return flag ? { n: 1 } : "text" }
    export async function shapesLater(flag) { return shapes(flag) }
  `)
  write(join(fixture, "index.d.ts"), `
    export declare const events: string[]
    export declare class Counter {
      #private
      readonly label: string
      next(by: number): number
      name(): string
      snapshot(): { count: number; label: string }
      later(): Promise<{ count: number }>
    }
    export declare function counter(label: string): Counter
    export declare function total(options: { counter: Counter; by: number }): number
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
    export declare function mixed(flag: boolean): { n: number } | string
    export declare function shapesLater(flag: boolean): Promise<{ a: number } | { b: string }>
  `)
  const output = join(root, "output", "Main")
  return {
    output,
    check: (calls: CallRequest[], extra: object = {}) => checkBatch(output, { references: true, calls, ...extra }),
    async load(result: CallBatchResult) {
      assert.ok("js" in result, JSON.stringify(result))
      const file = join(output, `foreign-${Math.random().toString(36).slice(2)}.mjs`)
      write(file, result.js)
      return import(pathToFileURL(file).href)
    },
    events: async (): Promise<string[]> => (await import(pathToFileURL(join(fixture, "index.js")).href)).events,
  }
}

const errorsAt = (result: CallBatchResult, index: number) => {
  assert.ok("errors" in result, JSON.stringify(result))
  return result.errors.filter((e: BatchError) => e.index === index).map(e => e.message).join("\n")
}

const zod = [
  { specifier: "zod", name: "string", args: [] },
  { specifier: "zod", name: "object", args: [{ record: { name: { invoke: 0 } } }] },
  { receiver: 1, name: "parse", args: [{ record: { name: "String" } }] },
] as const satisfies CallRequest[]

test("validates a record with a module-private Zod schema", async t => {
  const { check, load } = project(t)
  const result = check([...zod])
  assert.ok("results" in result, JSON.stringify(result))
  assert.deepEqual(result.results, [{ opaque: 0 }, { opaque: 1 }, { record: { name: "String" } }])
  const { $npmCall0, $npmCall1, $npmCall2 } = await load(result)
  const schema = $npmCall1({ name: $npmCall0 })()
  const validate = (input: unknown) => $npmCall2(schema)(input)()
  const input = { name: "Ana" }
  const output = validate(input)
  assert.deepEqual(output, { name: "Ana" })
  assert.notEqual(output, input)
  assert.throws(() => validate({ name: 3 }), (error: Error) => error.constructor.name === "ZodError")
})

test("keeps Zod's generic instantiation across references", t => {
  const { check } = project(t)
  const number = check([
    { specifier: "zod", name: "number", args: [] },
    { specifier: "zod", name: "object", args: [{ record: { age: { invoke: 0 }, name: { invoke: 0 } } }] },
    { receiver: 1, name: "parse", args: ["String"] },
  ])
  assert.ok("results" in number, JSON.stringify(number))
  assert.deepEqual(number.results![2], { record: { age: "Number", name: "Number" } })
  const optional = check([
    { specifier: "zod", name: "string", args: [] },
    { receiver: 0, name: "optional", args: [] },
    { specifier: "zod", name: "object", args: [{ record: { name: { ref: 1 } } }] },
    { receiver: 2, name: "parse", args: ["String"] },
  ])
  assert.match(errorsAt(optional, 3), /optional field 'name'/)
  assert.equal(errorsAt(optional, 1), "")
})

test("preserves the receiver of methods and runs nested effects once per run", async t => {
  const { check, load, events } = project(t)
  const result = check([
    { specifier: "counter", name: "counter", args: ["String"] },
    { receiver: 0, name: "next", args: ["Int"] },
    { specifier: "counter", name: "total", args: [{ record: { counter: { invoke: 0 }, by: { literal: 2 } } }] },
    { specifier: "counter", name: "total", args: [{ record: { counter: { ref: 0 }, by: "Int" } }] },
    { receiver: 0, name: "snapshot", args: [] },
    { receiver: 0, name: "later", args: [] },
    { specifier: "counter", name: "same", args: [{ ref: 0 }] },
    { receiver: 6, name: "name", args: [] },
  ])
  assert.ok("results" in result, JSON.stringify(result))
  assert.deepEqual(result.results, [
    { opaque: 0 }, "Number", "Number", "Number",
    { record: { count: "Number", label: "String" } },
    { promise: { record: { count: "Number" } } },
    { opaque: 6 },
    "String",
  ])
  const adapter = await load(result)
  const log = await events()
  const make = adapter.$npmCall0("a")
  assert.equal(log.length, 0)
  const a = make()
  const next = adapter.$npmCall1(a)(5)
  assert.deepEqual(log, ["new a"])
  assert.equal(next(), 5)
  assert.equal(next(), 10)

  // An invoked effect runs inside the enclosing effect, once per run.
  const fresh = adapter.$npmCall2({ counter: make, by: 7 })
  assert.equal(log.filter(e => e.startsWith("new")).length, 1)
  assert.equal(fresh(), 0)
  assert.equal(fresh(), 0)
  assert.equal(log.filter(e => e.startsWith("new")).length, 3)

  // A reference is the value PureScript already holds, not a new effect.
  assert.equal(adapter.$npmCall3({ counter: a, by: 3 })(), 30)
  assert.equal(log.filter(e => e.startsWith("new")).length, 3)

  // Records are fresh copies of the checked fields only.
  const snapshot = adapter.$npmCall4(a)()
  assert.deepEqual(snapshot, { count: 10, label: "a" })
  snapshot.count = 99
  assert.deepEqual(adapter.$npmCall4(a)(), { count: 10, label: "a" })
  assert.notEqual(adapter.$npmCall4(a)(), adapter.$npmCall4(a)())
  assert.deepEqual(await adapter.$npmCall5(a)(), { count: 10 })

  // A generic call returns the receiver it was given, still an instance.
  const handle = adapter.$npmCall6(a)()
  assert.equal(handle, a)
  assert.equal(adapter.$npmCall7(handle)(), "a")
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

test("reports method and argument errors at the call that makes them", t => {
  const { check } = project(t)
  const result = check([
    { specifier: "counter", name: "counter", args: ["String"] },
    { receiver: 0, name: "missing", args: [] },
    { receiver: 0, name: "next", args: ["String"] },
    { receiver: 0, name: "snapshot", args: [] },
    { receiver: 3, name: "count", args: [] },
    { specifier: "counter", name: "total", args: [{ record: { counter: { ref: 3 }, by: "Int" } }] },
    { specifier: "counter", name: "total", args: [{ record: { counter: { ref: 0 }, by: "Int", extra: "Int" } }] },
    { receiver: 0, name: "label", args: [] },
    { receiver: 0, name: "next", args: ["Int"] },
  ])
  assert.equal(errorsAt(result, 0), "")
  assert.match(errorsAt(result, 1), /^TS2339:.*'missing'/)
  assert.match(errorsAt(result, 2), /^TS2345:.*'string'.*'number'/)
  assert.equal(errorsAt(result, 3), "")
  assert.match(errorsAt(result, 4), /^TS2349:/)
  assert.match(errorsAt(result, 5), /^TS2739:.*'Counter'/)
  assert.match(errorsAt(result, 6), /^TS2353:.*'extra'/)
  assert.match(errorsAt(result, 7), /^TS2349:/)
  assert.equal(errorsAt(result, 8), "")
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

test("rejects references that do not name an earlier call", t => {
  const { output, check } = project(t)
  const made = { specifier: "counter", name: "counter", args: ["String"] } as const
  const result = check([
    made,
    { receiver: 1, name: "next", args: ["Int"] },
    { specifier: "counter", name: "same", args: [{ ref: 2 }] },
    { specifier: "counter", name: "same", args: [{ invoke: -1 }] },
    { specifier: "counter", name: "same", args: [{ record: { x: { ref: 0.5 } } }] },
    { receiver: 0, name: "next } = x; throw 1; ({", args: [] },
  ])
  assert.equal(errorsAt(result, 0), "")
  assert.match(errorsAt(result, 1), /receiver must name an earlier call, not 1/)
  assert.match(errorsAt(result, 2), /argument 1 must name an earlier call, not 2/)
  assert.match(errorsAt(result, 3), /not -1/)
  assert.match(errorsAt(result, 4), /field "x" of argument 1 must name an earlier call, not 0.5/)
  assert.match(errorsAt(result, 5), /simple method name/)
  const without = checkBatch(output, { calls: [made, { receiver: 0, name: "next", args: [{ ref: 0 }] }] })
  assert.match(errorsAt(without, 1), /receiver needs a request with "references": true[^]*argument 1 needs/)
})

test("keeps records and objects out of batches without references", t => {
  const { output } = project(t)
  const result = checkBatch(output, { calls: [{ specifier: "counter", name: "counter", args: ["String"] }] })
  assert.match(errorsAt(result, 0), /Unsupported result type 'Counter'/)
})

test("emits imports with referenced calls and labels errors by kind", async t => {
  const { check, load } = project(t)
  const imports = [{ specifier: "counter", name: "same", args: ["String"], result: "String" }]
  const result = check([...zod], { imports })
  const adapter = await load(result)
  assert.deepEqual(Object.keys(adapter).sort(), ["$npmCall0", "$npmCall1", "$npmCall2", "same"])
  assert.equal(adapter.same("x")(), "x")
  const failed = check([zod[0], { receiver: 0, name: "parse", args: ["Int"] }, { receiver: 0, name: "nope", args: [] }],
    { imports: [{ ...imports[0], result: "Number" }] })
  assert.ok("errors" in failed)
  assert.deepEqual(failed.errors.map(e => [e.kind, e.index]), [["import", 0], ["call", 2]])
})

function run(request: unknown) {
  return spawnSync(process.execPath, [worker], { input: JSON.stringify(request), cwd: tmpdir(), encoding: "utf8" })
}

test("speaks the reference protocol and rejects malformed references", async t => {
  const { output, load } = project(t)
  const ok = run({ directory: output, references: true, calls: zod })
  assert.equal(ok.status, 0, ok.stderr)
  const success = JSON.parse(ok.stdout)
  assert.deepEqual(success.results, [{ opaque: 0 }, { opaque: 1 }, { record: { name: "String" } }])
  const { $npmCall0, $npmCall1, $npmCall2 } = await load(success)
  assert.deepEqual($npmCall2($npmCall1({ name: $npmCall0 })())({ name: "Ana" })(), { name: "Ana" })

  const string = { specifier: "zod", name: "string", args: [] }
  for (const request of [
    { directory: output, calls: [string, { receiver: 0, name: "parse", args: [] }] },
    { directory: output, calls: [string, { specifier: "zod", name: "object", args: [{ invoke: 0 }] }] },
    { directory: output, references: "yes", calls: [string] },
    { directory: output, references: true, calls: [{ receiver: 0, name: "parse", args: [] }] },
    { directory: output, references: true, calls: [string, { receiver: 1, name: "parse", args: [] }] },
    { directory: output, references: true, calls: [string, { receiver: "0", name: "parse", args: [] }] },
    { directory: output, references: true, calls: [string, { receiver: 0, specifier: "zod", name: "parse", args: [] }] },
    { directory: output, references: true, calls: [string, { receiver: 0, name: "parse", args: [{ ref: 1 }] }] },
    { directory: output, references: true, calls: [string, { receiver: 0, name: "parse", args: [{ ref: 1.5 }] }] },
    { directory: output, references: true, calls: [string, { receiver: 0, name: "parse", args: [{ ref: 0, invoke: 0 }] }] },
    { directory: output, references: true, calls: [string, { receiver: 0, name: "parse", args: [{ record: { x: { invoke: 3 } } }] }] },
  ]) {
    const child = run(request)
    assert.equal(child.status, 2, JSON.stringify(request) + child.stdout + child.stderr)
    assert.equal(child.stdout, "")
    assert.match(child.stderr, /Malformed request/)
  }
})
