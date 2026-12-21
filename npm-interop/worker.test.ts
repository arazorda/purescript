import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { pathToFileURL } from "node:url"

const worker = join(import.meta.dirname, "worker.ts")

// The standalone one-shot CLI also accepts input to EOF.
function run(input: string) {
  return spawnSync(process.execPath, [worker], { input, cwd: tmpdir(), encoding: "utf8" })
}

function request(directory: string, imports: unknown[]) {
  const child = run(JSON.stringify({ directory, imports }))
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout)
}

function write(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, text)
}

// A consumer project with its own node_modules, unrelated to the worker's.
function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "purs-npm-worker-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const pkg = (name: string, js: string, dts?: string) => {
    const dir = join(root, "node_modules", name)
    write(join(dir, "package.json"), JSON.stringify({
      name, type: "module", exports: { ".": dts ? { types: "./index.d.ts", default: "./index.js" } : "./index.js" },
    }))
    write(join(dir, "index.js"), js)
    if (dts) write(join(dir, "index.d.ts"), dts)
  }
  pkg("greeter", `
    export let calls = 0
    export function greet(name, times) { calls++; return ("hi " + name).repeat(times) }
    export function now() { calls++; return 42.5 }
    export function negate(flag) { return !flag }
    export function loose(x) { return String(x) }
    export function vague() { return "?" }
    export function free() { return 1 }
    export function shout(s) { return s.toUpperCase() }
  `, `
    export declare let calls: number
    export declare function greet(name: string, times: number): string
    export declare function now(): number
    export declare function negate(flag: boolean): boolean
    export declare function loose(x: any): string
    export declare function vague(): any
    export declare function free<T>(): T
    export declare function shout(s: string): string
  `)
  pkg("broken", "", "export declare function broken(): string\nexport type Bad = UnknownType")
  pkg("untyped", "export function plain() { return 1 }")
  // Packages are resolved beside the output, which may not exist yet.
  return { root, output: join(root, "output", "Main") }
}

test("curries the batch exports and waits for the effect to invoke a function", async t => {
  const { root, output } = project(t)
  const result = request(output, [
    { specifier: "greeter", name: "greet", args: ["String", "Int"], result: "String" },
    { specifier: "greeter", name: "negate", args: ["Boolean"], result: "Boolean" },
    { specifier: "greeter", name: "now", args: [], result: "Number" },
  ])
  assert.ok("js" in result, JSON.stringify(result))
  const file = join(output, "adapter.mjs")
  write(file, result.js)
  const adapter = await import(pathToFileURL(file).href)
  assert.deepEqual(Object.keys(adapter).sort(), ["greet", "negate", "now"])
  const lib = await import(pathToFileURL(join(root, "node_modules/greeter/index.js")).href)
  const before = lib.calls
  const action = adapter.greet("a")(2)
  assert.equal(lib.calls, before)
  assert.equal(action(), "hi ahi a")
  assert.equal(adapter.negate(false)(), true)
  assert.equal(adapter.now(), 42.5)
})

test("reports each contract failure at the index of its import", t => {
  const { output } = project(t)
  const { errors } = request(output, [
    { specifier: "greeter", name: "greet", args: ["String", "Int"], result: "String" },
    { specifier: "greeter", name: "free", args: [], result: "String" },
    { specifier: "greeter", name: "now", args: [], result: "String" },
    { specifier: "greeter", name: "absent", args: [], result: "String" },
    { specifier: "missing", name: "fromMissing", args: [], result: "Number" },
    { specifier: "untyped", name: "plain", args: [], result: "Number" },
    { specifier: "greeter", name: "loose", args: ["Int"], result: "String" },
    { specifier: "greeter", name: "vague", args: [], result: "String" },
    { specifier: "greeter", name: "shout", args: [], result: "String" },
    { specifier: "broken", name: "broken", args: [], result: "String" },
  ])
  const at = (index: number) => errors.filter((e: { index: number }) => e.index === index)
    .map((e: { message: string }) => e.message).join("\n")
  assert.equal(at(0), "")
  // A desired result type must not instantiate a generic return type.
  assert.match(at(1), /^TS2322:.*'unknown'/)
  assert.match(at(2), /^TS2322:.*'number'.*'string'/)
  assert.match(at(3), /^TS2305:.*absent/)
  assert.match(at(4), /^TS2307:.*'missing'/)
  assert.match(at(5), /^TS7016:.*'untyped'/)
  assert.match(at(6), /parameter 'x'.*any/)
  assert.match(at(7), /untyped result/)
  assert.match(at(8), /^TS2554:/)
  assert.match(at(9), /^TS2304:.*UnknownType/)
})

test("the worker bounds symbol queries and keeps them apart from builds", () => {
  const specifier = "greeter"
  for (const request of [
    { symbols: { specifier, limit: 501 } },
    { symbols: { specifier, identifier: "greet", prefix: "g" } },
    { symbols: { specifier }, calls: [] },
  ]) {
    const child = run(JSON.stringify({ directory: tmpdir(), ...request }))
    assert.equal(child.status, 2)
    assert.equal(child.stdout, "")
    assert.match(child.stderr, /Malformed request:.*symbols/)
  }
})

test("an ambient declaration cannot supply a missing runtime package", t => {
  const { root, output } = project(t)
  const dir = join(root, "node_modules/greeter")
  write(join(dir, "index.d.ts"), '/// <reference path="./ambient.d.ts" />\nexport function now(): number')
  write(join(dir, "ambient.d.ts"), 'declare module "phantom" { export function read(): string }')
  const { errors } = request(output, [
    { specifier: "greeter", name: "now", args: [], result: "Number" },
    { specifier: "phantom", name: "read", args: [], result: "String" },
  ])
  assert.equal(errors.length, 1)
  assert.equal(errors[0].index, 1)
  assert.match(errors[0].message, /phantom.*cannot resolve/i)
})
