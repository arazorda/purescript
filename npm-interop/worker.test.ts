import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { pathToFileURL } from "node:url"

const worker = join(import.meta.dirname, "worker.ts")

// The standalone one-shot CLI also accepts input to EOF.
function run(input: string, cwd = tmpdir()) {
  const child = spawnSync(process.execPath, [worker], { input, cwd, encoding: "utf8" })
  return { status: child.status, stdout: child.stdout, stderr: child.stderr }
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
    export function count() { return 1 }
    export function shout(s) { return s.toUpperCase() }
  `, `
    export declare let calls: number
    export declare function greet(name: string, times: number): string
    export declare function now(): number
    export declare function negate(flag: boolean): boolean
    export declare function loose(x: any): string
    export declare function vague(): any
    export declare function count(): number
    export declare function shout(s: string): string
  `)
  pkg("other", "export function greet(n) { return n * 2 }", "export declare function greet(n: number): number")
  pkg("untyped", "export function plain() { return 1 }")
  // Packages are resolved beside the output, which may not exist yet.
  return { root, output: join(root, "output", "Main") }
}

async function load(t: TestContext, dir: string, js: string) {
  const file = join(dir, `adapter-${Math.random().toString(36).slice(2)}.mjs`)
  write(file, js)
  return import(pathToFileURL(file).href)
}

test("emits one module for a single import that runs inside Effect", async t => {
  const { root, output } = project(t)
  const result = request(output, [{ specifier: "greeter", name: "now", args: [], result: "Number" }])
  assert.deepEqual(Object.keys(result), ["js"])
  const adapter = await load(t, output, result.js)
  const lib = await import(pathToFileURL(join(root, "node_modules/greeter/index.js")).href)
  const before = lib.calls
  assert.equal(typeof adapter.now, "function")
  assert.equal(lib.calls, before)
  assert.equal(adapter.now(), 42.5)
  assert.equal(lib.calls, before + 1)
})

test("emits every adapter of a batch with distinct aliases for equal export names", async t => {
  const { root, output } = project(t)
  const result = request(output, [
    { specifier: "greeter", name: "greet", args: ["String", "Int"], result: "String" },
    { specifier: "greeter", name: "negate", args: ["Boolean"], result: "Boolean" },
    { specifier: "greeter", name: "now", args: [], result: "Number" },
  ])
  assert.ok("js" in result, JSON.stringify(result))
  const adapter = await load(t, output, result.js)
  assert.deepEqual(Object.keys(adapter).sort(), ["greet", "negate", "now"])
  const lib = await import(pathToFileURL(join(root, "node_modules/greeter/index.js")).href)
  const before = lib.calls
  const action = adapter.greet("a")(2)
  assert.equal(lib.calls, before)
  assert.equal(action(), "hi ahi a")
  assert.equal(adapter.negate(false)(), true)
  assert.equal(adapter.now(), 42.5)

  // The same export name from another package cannot shadow the first import.
  const other = request(output, [
    { specifier: "other", name: "greet", args: ["Int"], result: "Number" },
    { specifier: "greeter", name: "negate", args: ["Boolean"], result: "Boolean" },
  ])
  const second = await load(t, output, other.js)
  assert.equal(second.greet(4)(), 8)
  assert.equal(second.negate(true)(), false)
})

test("reports each contract failure at the index of its import", t => {
  const { output } = project(t)
  const { errors } = request(output, [
    { specifier: "greeter", name: "greet", args: ["String", "Int"], result: "String" },
    { specifier: "greeter", name: "greet", args: ["Int", "Int"], result: "String" },
    { specifier: "greeter", name: "now", args: [], result: "String" },
    { specifier: "greeter", name: "absent", args: [], result: "String" },
    { specifier: "missing", name: "fromMissing", args: [], result: "Number" },
    { specifier: "untyped", name: "plain", args: [], result: "Number" },
    { specifier: "greeter", name: "loose", args: ["Int"], result: "String" },
    { specifier: "greeter", name: "vague", args: [], result: "String" },
    { specifier: "greeter", name: "count", args: [], result: "Int" },
    { specifier: "greeter", name: "negate", args: ["Array Int"], result: "Boolean" },
    { specifier: "greeter", name: "shout", args: [], result: "String" },
  ])
  const at = (index: number) => errors.filter((e: { index: number }) => e.index === index)
    .map((e: { message: string }) => e.message).join("\n")
  assert.equal(at(0), "")
  assert.match(at(1), /twice/)
  assert.match(at(2), /^TS2322:.*'number'.*'string'/)
  assert.match(at(3), /^TS2305:.*absent/)
  assert.match(at(4), /^TS2307:.*'missing'/)
  assert.match(at(5), /^TS7016:.*'untyped'/)
  assert.match(at(6), /parameter 'x'.*any/)
  assert.match(at(7), /untyped result/)
  assert.match(at(8), /result type 'Int'/)
  assert.match(at(9), /argument 1 type 'Array Int'/)
  assert.match(at(10), /^TS2554:/)
  assert.deepEqual(errors.map((e: { index: number }) => e.index), errors.map((e: { index: number }) => e.index).sort((a: number, b: number) => a - b))
})

test("reports wrong arguments even when every other import is valid", t => {
  const { output } = project(t)
  const { errors } = request(output, [
    { specifier: "greeter", name: "now", args: [], result: "Number" },
    { specifier: "greeter", name: "greet", args: ["String", "String"], result: "String" },
  ])
  assert.deepEqual(errors.map((e: { index: number }) => e.index), [1])
  assert.match(errors[0].message, /^TS2345:.*'string'.*'number'/)
})

test("cannot inject code through names or specifiers", async t => {
  const { output } = project(t)
  const { errors } = request(output, [
    { specifier: "greeter", name: "now } from 'node:fs'; export { x as now", args: [], result: "Number" },
    { specifier: "data:text/javascript,export function now() { return 1 }", name: "now", args: [], result: "Number" },
    { specifier: "node:process", name: "count", args: [], result: "Number" },
    { specifier: "greeter\"; import 'node:fs'; \"", name: "negate", args: [], result: "Boolean" },
    { specifier: "greeter", name: "delete", args: [], result: "Number" },
    { specifier: "greeter", name: "$npm0", args: [], result: "Number" },
    { specifier: "greeter", name: "prime'", args: [], result: "Number" },
  ])
  const indices = new Set(errors.map((e: { index: number }) => e.index))
  assert.deepEqual([...indices], [0, 1, 2, 3, 4, 5, 6])
  assert.equal(errors.find((e: { index: number }) => e.index === 3).message.match(/^TS2307:/)?.[0], "TS2307:")
  assert.ok(!errors.some((e: { message: string }) => /twice/.test(e.message)))
})

test("accepts an empty batch", async t => {
  const { output } = project(t)
  const { js } = request(output, [])
  assert.deepEqual(Object.keys(await load(t, output, js)), [])
})

test("rejects malformed requests with a nonzero exit and no output", () => {
  for (const input of [
    "",
    "{",
    "[]",
    JSON.stringify({ imports: [] }),
    JSON.stringify({ directory: "/tmp" }),
    JSON.stringify({ directory: "/tmp", imports: [{ specifier: "x", name: "y", args: "Int", result: "String" }] }),
    JSON.stringify({ directory: "/tmp", imports: [{ specifier: "x", name: "y", args: [1], result: "String" }] }),
    JSON.stringify({ directory: "/tmp", imports: [{ specifier: "x", name: "y", args: [] }] }),
  ]) {
    const child = run(input)
    assert.notEqual(child.status, 0, input)
    assert.equal(child.stdout, "", input)
    assert.match(child.stderr, /Malformed request/, input)
  }
})

test("the compiler session rechecks declarations, recovers from contract errors and checks runtime files", { timeout: 30000 }, async t => {
  const { root, output } = project(t)
  const child = spawn(process.execPath, ["--experimental-import-meta-resolve", "--", worker, "--stdio"])
  t.after(() => { child.kill() })
  const exit = once(child, "exit")
  const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let stderr = ""
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk })
  const check = async () => {
    const calls = [{ specifier: "other", name: "greet", args: ["Int"] }]
    child.stdin.write(JSON.stringify({ directory: output, references: true, calls }) + "\n")
    const next = await messages.next()
    assert.ok(!next.done, stderr)
    return JSON.parse(next.value)
  }
  assert.deepEqual((await check()).results, ["Number"])
  const dir = join(root, "node_modules", "other")
  write(join(dir, "index.d.ts"), "export declare function greet(x: string): string")
  assert.match((await check()).errors[0].message, /number.*string/)
  write(join(dir, "index.d.ts"), "export declare function greet(x: number): string")
  assert.deepEqual((await check()).results, ["String"])
  rmSync(join(dir, "index.js"))
  assert.match((await check()).errors[0].message, /other.*(runtime|[.]js)/i)
  child.stdin.end()
  assert.equal((await exit)[0], 0, stderr)
})

test("compiler and editor requests share one project and recover from missing packages", t => {
  const { output: directory } = project(t)
  const input = [
    { symbols: { specifier: "missing-package", prefix: "g" } },
    { symbols: { specifier: "greeter", prefix: "g", limit: 1 } },
    { calls: [{ specifier: "greeter", name: "greet", args: ["String", "Int"] }], references: true },
    { symbols: { specifier: "greeter", identifier: "greet" } },
  ].map(request => JSON.stringify({ directory, ...request })).join("\n") + "\n"
  const child = spawnSync(process.execPath, [worker, "--stdio"], { input, encoding: "utf8", timeout: 30000 })
  assert.equal(child.status, 0, child.stderr)
  const [missing, completion, compiled, exact] = child.stdout.trim().split("\n").map(line => JSON.parse(line))
  assert.match(missing.error, /missing-package/)
  assert.equal(completion.symbols.length, 1)
  assert.equal(completion.symbols[0].name, "greet")
  assert.match(completion.symbols[0].type, /times: number/)
  assert.deepEqual(compiled.results, ["String"])
  assert.deepEqual(exact, completion)
})

test("the worker rejects ambiguous or malformed symbol queries", () => {
  const specifier = "greeter"
  for (const request of [
    { symbols: {} },
    { symbols: { specifier, prefix: 1 } },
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
