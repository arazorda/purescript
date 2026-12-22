import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
import { load, save } from "./cache.ts"
import { check } from "./checker.ts"
import { NpmProject } from "./project.ts"
import type { Arg, Call } from "./protocol.ts"

const hello = { type: "module", exports: { types: "./index.d.ts", default: "./index.js" } }
const types = 'export { hello } from "./more.js"'
const more = "export declare function hello(name?: string): string"

function workspace(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "npm-project-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = (file: string) => join(root, file)
  const write = (file: string, text: string) => {
    mkdirSync(dirname(path(file)), { recursive: true })
    writeFileSync(path(file), text)
  }
  const install = (dir: string, manifest: object, files: Record<string, string>) => {
    write(join(dir, "package.json"), JSON.stringify(manifest))
    for (const [name, text] of Object.entries(files)) write(join(dir, name), text)
  }
  const calling = (specifiers: string[], ...args: Arg[]) => ({
    tag: "check" as const,
    directory: path("output/Main"),
    calls: specifiers.map((specifier, i): Call => ({ binding: `call${i}`, member: "hello", target: { tag: "package", specifier }, args })),
  })
  const alpha = { "index.d.ts": types, "more.d.ts": more, "index.js": "export const hello = () => 1" }
  install("node_modules/alpha", hello, alpha)
  return { path, write, install, calling, alpha }
}

async function problems(project: NpmProject, { directory, calls }: { directory: string, calls: Call[] }) {
  const outcome = await check(project, directory, calls)
  return "response" in outcome ? [] : outcome.errors.map(({ call, message }) => [call, message])
}

async function cache(project: NpmProject, request: ReturnType<ReturnType<typeof workspace>["calling"]>) {
  assert.equal(load(request), undefined)
  const outcome = await check(project, request.directory, request.calls)
  assert.ok("response" in outcome, JSON.stringify(outcome))
  save(request, outcome.response, outcome.inputs)
  return outcome.response
}

test("accepts runtime resolution of the checked package, subpaths and linked workspaces", async t => {
  const { path, install, calling, alpha } = workspace(t)
  install("node_modules/beta", { type: "module", exports: { "./sub": { types: "./sub/index.d.ts", default: "./sub/index.js" } } },
    { "sub/index.d.ts": more, "sub/index.js": "" })
  install("packages/gamma", hello, alpha)
  symlinkSync(path("packages/gamma"), path("node_modules/gamma"), "dir")
  assert.deepEqual(await problems(new NpmProject(), calling(["alpha", "beta/sub", "gamma"])), [])
})

test("rejects missing runtime JavaScript", async t => {
  const { path, install, calling } = workspace(t)
  rmSync(path("node_modules/alpha/index.js"))
  install("node_modules/beta", { type: "module", exports: { types: "./index.d.ts" } }, { "index.d.ts": more })
  const found = await problems(new NpmProject(), calling(["alpha", "beta"]))
  assert.deepEqual(found.map(([call]) => call), [0, 1])
})

test("rejects a runtime package other than the checked one", async t => {
  const { install, calling } = workspace(t)
  // Types come from the outer install, but Node.js finds the nearer copy.
  install("output/node_modules/alpha", { type: "module", main: "index.js" }, { "index.js": "" })
  // Types from DefinitelyTyped are another package than the one that runs.
  install("node_modules/zeta", { type: "module", main: "index.js" }, { "index.js": "" })
  install("node_modules/@types/zeta", { types: "index.d.ts" }, { "index.d.ts": more })
  const found = await problems(new NpmProject(), calling(["alpha", "zeta"]))
  assert.deepEqual(found.map(([call]) => call), [0, 1])
})

test("resolves at runtime afresh after a manifest changes", async t => {
  const { write, calling } = workspace(t)
  const project = new NpmProject()
  assert.deepEqual(await problems(project, calling(["alpha"])), [])
  write("node_modules/alpha/package.json", JSON.stringify({ ...hello, exports: { types: "./index.d.ts", default: "./gone.js" } }))
  assert.match(String(await problems(project, calling(["alpha"]))), /gone\.js/)
})

test("caches every input of a warm check, even declarations it did not parse again", async t => {
  const { write, calling } = workspace(t)
  const project = new NpmProject()
  await problems(project, calling(["alpha"]))
  const request = calling(["alpha"])
  assert.deepEqual(await cache(project, request), load(request))
  write("node_modules/alpha/more.d.ts", more.replace("): string", "): number"))
  assert.equal(load(request), undefined)
})

test("a changed literal misses the cache", async t => {
  const { calling } = workspace(t)
  await cache(new NpmProject(), calling(["alpha"], { tag: "literal", value: "a" }))
  assert.equal(load(calling(["alpha"], { tag: "literal", value: 1 })), undefined)
})

test("a nearer copy of the package misses the cache", async t => {
  const { path, install, calling } = workspace(t)
  const request = calling(["alpha"])
  await cache(new NpmProject(), request)
  install("output/node_modules/alpha", { type: "module", main: "index.js" }, { "index.js": "" })
  assert.equal(load(request), undefined)
  rmSync(path("output/node_modules"), { recursive: true })
  assert.ok(load(request))
})

test("deleted runtime JavaScript misses the cache", async t => {
  const { path, calling } = workspace(t)
  const request = calling(["alpha"])
  await cache(new NpmProject(), request)
  rmSync(path("node_modules/alpha/index.js"))
  assert.equal(load(request), undefined)
})

test("accepts and caches node:* built-ins checked against @types/node, and rejects spoofed declarations", async t => {
  const { path, install } = workspace(t)
  const request = {
    tag: "check" as const,
    directory: path("output/Main"),
    calls: [{ binding: "call0", member: "randomInt", target: { tag: "package" as const, specifier: "node:crypto" }, args: [{ tag: "literal" as const, value: 10 }] }],
  }
  // Without @types/node, node:crypto fails.
  assert.equal((await problems(new NpmProject(), request)).length > 0, true)
  // A third-party ambient declaration for node:crypto is rejected.
  install("node_modules/spoof", { type: "module", main: "index.js", types: "index.d.ts" }, {
    "index.js": "export const ok = () => 1",
    "index.d.ts": '/// <reference path="./ambient.d.ts" />\nexport declare function ok(): number',
    "ambient.d.ts": 'declare module "node:crypto" { export function randomInt(n: number): number }',
  })
  const spoofed = {
    ...request,
    calls: [
      { binding: "call0", member: "ok", target: { tag: "package" as const, specifier: "spoof" }, args: [] },
      { ...request.calls[0]!, binding: "call1" },
    ],
  }
  assert.match(String(await problems(new NpmProject(), spoofed)), /@types\/node|Cannot find/)
  // With @types/node installed, node:crypto checks and hits the cache cleanly.
  mkdirSync(path("node_modules/@types"), { recursive: true })
  symlinkSync(join(import.meta.dirname, "node_modules/@types/node"), path("node_modules/@types/node"), "dir")
  const project = new NpmProject()
  assert.deepEqual(await problems(project, request), [])
  assert.deepEqual(await cache(project, request), load(request))
  // Dual ESM/CJS packages check their ESM ("import") declaration.
  install("node_modules/dual", {
    exports: {
      ".": {
        import: { types: "./index.d.mts", default: "./index.mjs" },
        require: { types: "./index.d.cts", default: "./index.cjs" },
      },
    },
  }, {
    "index.d.mts": "export declare function hello(): string",
    "index.mjs": 'export const hello = () => "esm"',
    "index.d.cts": "export declare function hello(): number",
    "index.cjs": "exports.hello = () => 1",
  })
  const dual = await check(project, path("output/Main"), [
    { binding: "call0", member: "hello", target: { tag: "package", specifier: "dual" }, args: [] },
  ])
  assert.ok("response" in dual, JSON.stringify(dual))
  assert.deepEqual(dual.response.calls[0]!.result, { tag: "String" })
})
