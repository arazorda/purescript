import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { pathToFileURL } from "node:url"
import { checkBatch, type Arg, type BatchError, type CallBatchResult, type Callback, type CallRequest } from "./checker.ts"

const worker = join(import.meta.dirname, "worker.ts")

function write(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, text)
}

// A consumer project with a fixture library that calls back. 'events' records
// every call the library makes, in order.
function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "purs-npm-callbacks-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fixture = join(root, "node_modules", "hooks")
  write(join(fixture, "package.json"), JSON.stringify({
    name: "hooks", type: "module", exports: { ".": { types: "./index.d.ts", default: "./index.js" } },
  }))
  write(join(fixture, "index.js"), `
    export const events = []
    export function apply(x, f) { events.push("apply"); return f(x) }
    export function each(label, f) {
      for (let n = 0; n < 3; n++) f(label + n, n)
      return 3
    }
    export function twice(f) { f(); f(); return 2 }
    export function fold(f) { return [1, 2, 3].reduce((acc, x) => f(acc, x), 10) }
    export class Box {
      constructor(value) { this.value = value }
      map(f) { return new Box(f(this.value)) }
      get() { return this.value }
    }
    export function box(value) { return new Box(value) }
    export class Emitter {
      #listeners = []
      on(f) { return this.#listeners.push(f) }
      emit(n) { for (const f of this.#listeners) f(n); return this.#listeners.length }
    }
    export function emitter() { return new Emitter() }
    export function choose(f) { return f("a") }
    export function format(f) { return "[" + f(2) + "]" }
    export function ignore(f) { f(1) }
    export function optional(f) { f() }
    export function rest(f) { f("a") }
    export function loose(f) { f(1) }
    export function opaque(f) { f({ a: "x" }) }
    export function mystery(f) { f(1) }
    export function maybe(f) { f(undefined) }
    export function untyped(f) { f(1) }
    export function free(f) { return f(1) }
  `)
  write(join(fixture, "index.d.ts"), `
    export declare const events: string[]
    export declare function apply<T, U>(x: T, f: (x: T) => U): U
    export declare function each(label: string, f: (item: string, n: number) => void): number
    export declare function twice(f: () => void): number
    export declare function fold(f: (acc: number, x: number) => number): number
    export declare class Box<T> {
      private value
      map<U>(f: (value: T) => U): Box<U>
      get(): T
    }
    export declare function box<T>(value: T): Box<T>
    export declare class Emitter {
      #private
      on(f: (n: number) => void): number
      emit(n: number): number
    }
    export declare function emitter(): Emitter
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

const callback = (args: Callback["args"], result: Callback["result"], effect: boolean): Arg =>
  ({ callback: { args, result, effect } })
const call = (name: string, ...args: Arg[]): CallRequest => ({ specifier: "hooks", name, args })

const errorsAt = (result: CallBatchResult, index: number) => {
  assert.ok("errors" in result, JSON.stringify(result))
  return result.errors.filter((e: BatchError) => e.index === index).map(e => e.message).join("\n")
}

// PureScript's view of an effect: a thunk, counted so tests can prove that
// each invocation runs it exactly once and that building it runs nothing.
function effects() {
  const runs: unknown[][] = []
  let built = 0
  return {
    runs,
    built: () => built,
    effect: (...inputs: unknown[]) => { built++; return () => { runs.push(inputs) } },
  }
}

test("infers an identity callback through a generic function", async t => {
  const { check, load } = project(t)
  const result = check([
    call("apply", "String", callback([null], { param: 0 }, false)),
    call("apply", { literal: 3 }, callback([null], "String", false)),
    call("apply", "Boolean", callback(["Boolean"], "Int", false)),
  ])
  assert.ok("callbacks" in result, JSON.stringify(result))
  assert.deepEqual(result.results, ["String", "String", "Number"])
  assert.deepEqual(result.callbacks, [
    { index: 0, arg: 1, args: ["String"] },
    { index: 1, arg: 1, args: ["Number"] },
    { index: 2, arg: 1, args: ["Boolean"] },
  ])
  const adapter = await load(result)
  assert.equal(adapter.$npmCall0("hi")((x: string) => x)(), "hi")
  assert.equal(adapter.$npmCall1(0)((n: number) => `n=${n}`)(), "n=3")
  assert.equal(adapter.$npmCall2(true)((b: boolean) => b ? 1 : 0)(), 1)
})

test("keeps generic methods and their receivers across callbacks", async t => {
  const { check, load } = project(t)
  const result = check([
    call("box", "String"),
    { receiver: 0, name: "map", args: [callback([null], { param: 0 }, false)] },
    { receiver: 1, name: "map", args: [callback([null], "Number", false)] },
    { receiver: 2, name: "get", args: [] },
    { receiver: 1, name: "get", args: [] },
  ])
  assert.ok("callbacks" in result, JSON.stringify(result))
  assert.deepEqual(result.results, [{ opaque: 0 }, { opaque: 1 }, { opaque: 2 }, "Number", "String"])
  assert.deepEqual(result.callbacks, [
    { index: 1, arg: 0, args: ["String"] },
    { index: 2, arg: 0, args: ["String"] },
  ])
  const adapter = await load(result)
  const box = adapter.$npmCall0("abc")()
  const same = adapter.$npmCall1(box)((s: string) => s)()
  const length = adapter.$npmCall2(same)((s: string) => s.length)()
  assert.equal(adapter.$npmCall3(length)(), 3)
  assert.equal(adapter.$npmCall4(same)(), "abc")
})

test("runs an effectful callback exactly once per invocation, only when the library calls it", async t => {
  const { check, load } = project(t)
  const result = check([
    call("each", "String", callback(["String", null], "Unit", true)),
    call("twice", callback([], "Unit", true)),
    call("fold", callback([null, null], "Number", false)),
    call("apply", "String", callback([null], "Int", true)),
  ])
  assert.ok("callbacks" in result, JSON.stringify(result))
  assert.deepEqual(result.results, ["Number", "Number", "Number", "Number"])
  assert.deepEqual(result.callbacks, [
    { index: 0, arg: 1, args: ["String", "Number"] },
    { index: 1, arg: 0, args: [] },
    { index: 2, arg: 0, args: ["Number", "Number"] },
    { index: 3, arg: 1, args: ["String"] },
  ])
  const adapter = await load(result)

  const each = effects()
  const action = adapter.$npmCall0("item")((item: string) => (n: number) => each.effect(item, n))
  assert.equal(each.built(), 0)
  assert.equal(action(), 3)
  assert.deepEqual(each.runs, [["item0", 0], ["item1", 1], ["item2", 2]])
  assert.equal(each.built(), 3)
  action()
  assert.equal(each.runs.length, 6)

  // No JS inputs: PureScript's Unit input is undefined.
  const units: unknown[] = []
  const twice = effects()
  assert.equal(adapter.$npmCall1((unit: unknown) => { units.push(unit); return twice.effect() })(), 2)
  assert.deepEqual(units, [undefined, undefined])
  assert.equal(twice.runs.length, 2)

  assert.equal(adapter.$npmCall2((acc: number) => (x: number) => acc + x)(), 16)
  let ran = 0
  assert.equal(adapter.$npmCall3("four")((s: string) => () => { ran++; return s.length })(), 4)
  assert.equal(ran, 1)
})

test("delays a registered callback until the library invokes it, every time", async t => {
  const { check, load } = project(t)
  const result = check([
    call("emitter"),
    { receiver: 0, name: "on", args: [callback(["Number"], "Unit", true)] },
    { receiver: 0, name: "emit", args: ["Int"] },
  ])
  assert.ok("callbacks" in result, JSON.stringify(result))
  assert.deepEqual(result.callbacks, [{ index: 1, arg: 0, args: ["Number"] }])
  const adapter = await load(result)
  const heard = effects()
  const emitter = adapter.$npmCall0()
  const register = adapter.$npmCall1(emitter)((n: number) => heard.effect(n))
  assert.equal(heard.built(), 0)
  assert.equal(register(), 1)
  assert.equal(heard.built(), 0)
  assert.equal(adapter.$npmCall2(emitter)(7)(), 1)
  assert.equal(adapter.$npmCall2(emitter)(8)(), 1)
  assert.deepEqual(heard.runs, [[7], [8]])
})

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

test("rejects callback contracts PureScript cannot express", t => {
  const { output, check } = project(t)
  const result = check([
    call("apply", "Int", callback(["Int"], "Int", false)),
    call("apply", "String", callback([null], "Unit", false)),
    call("twice", callback([], "String", false)),
    call("apply", "String", callback([null], { param: 1 }, false)),
    call("apply", "String", callback([null], "Array", false)),
    call("apply", { record: { f: callback([null], "String", false) } }, "String"),
    call("apply", "String", callback(["Array"], "String", false)),
  ])
  assert.match(errorsAt(result, 0), /does not guarantee an Int/)
  assert.match(errorsAt(result, 1), /only return Unit from an effect/)
  assert.match(errorsAt(result, 2), /no inputs, so it must be an effect/)
  assert.match(errorsAt(result, 3), /names input 1, which it does not have/)
  assert.match(errorsAt(result, 4), /result of the callback.*'Array'/)
  assert.match(errorsAt(result, 5), /callbacks must be top-level arguments/)
  assert.match(errorsAt(result, 6), /input 1 of the callback.*'Array'/)
  const plain = checkBatch(output, { calls: [call("twice", callback([], "Unit", true))] })
  assert.match(errorsAt(plain, 0), /needs a request with "references": true/)
})

test("reports mixed failures at their own calls and imports", t => {
  const { check } = project(t)
  const result = check([
    call("emitter"),
    { receiver: 0, name: "on", args: [callback(["String"], "Unit", true)] },
    { receiver: 0, name: "on", args: [callback([null], "Unit", true)] },
    call("absent", callback([], "Unit", true)),
    call("apply", "String", callback([null], { param: 0 }, false)),
  ], { imports: [{ specifier: "hooks", name: "fold", args: [], result: "Number" }] })
  assert.ok("errors" in result)
  assert.deepEqual(result.errors.map(e => [e.kind, e.index]), [["import", 0], ["call", 1], ["call", 3]])
  assert.match(result.errors[1]!.message, /^TS2345:[^]*'number'.*'string'/)
})

test("adds callbacks to the response only when a batch has them", t => {
  const { check } = project(t)
  const without = check([call("emitter")])
  assert.deepEqual(Object.keys(without).sort(), ["js", "results"])
})

function run(request: unknown) {
  return spawnSync(process.execPath, [worker], { input: JSON.stringify(request), cwd: tmpdir(), encoding: "utf8" })
}

test("speaks the callback protocol and rejects malformed callbacks", async t => {
  const { output, load } = project(t)
  const ok = run({ directory: output, references: true, calls: [call("apply", "String", callback([null], { param: 0 }, false))] })
  assert.equal(ok.status, 0, ok.stderr)
  const success = JSON.parse(ok.stdout)
  assert.deepEqual(success.callbacks, [{ index: 0, arg: 1, args: ["String"] }])
  assert.equal((await load(success)).$npmCall0("x")((s: string) => s + "!")(), "x!")

  const contract = run({ directory: output, references: true, calls: [call("twice", callback(["Int"], "Unit", true))] })
  assert.equal(contract.status, 0, contract.stderr)
  assert.deepEqual(JSON.parse(contract.stdout).errors.map((e: BatchError) => e.index), [0])

  const twice = (value: unknown) => ({ directory: output, references: true, calls: [{ specifier: "hooks", name: "twice", args: [value] }] })
  for (const request of [
    { directory: output, calls: [call("twice", callback([], "Unit", true))] },
    twice({ callback: { args: [], result: "Unit" } }),
    twice({ callback: { args: [], result: "Unit", effect: "yes" } }),
    twice({ callback: { args: [1], result: "Unit", effect: true } }),
    twice({ callback: { args: "String", result: "Unit", effect: true } }),
    twice({ callback: { args: [], result: { param: "0" }, effect: true } }),
    twice({ callback: { args: [], result: 1, effect: true } }),
    twice({ callback: [] }),
    twice({ callback: {}, ref: 0 }),
    twice({ record: { f: { callback: { args: [], result: "Unit", effect: true } } } }),
  ]) {
    const child = run(request)
    assert.equal(child.status, 2, JSON.stringify(request) + child.stdout + child.stderr)
    assert.equal(child.stdout, "")
    assert.match(child.stderr, /Malformed request/)
  }
})
