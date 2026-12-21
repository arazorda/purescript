import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { pathToFileURL } from "node:url"
import { compileImport, type NpmImport } from "./checker.ts"

const nanoid: NpmImport = {
  specifier: "nanoid", name: "nanoid", args: ["Int"], result: "String"
}

test("checks the installed nanoid export in the project's package context", () => {
  assert.match(compileImport(import.meta.dirname, nanoid), /from "nanoid"/)
})

for (const [label, change, diagnostic] of [
  ["wrong argument", { args: ["String"] }, /TS2345/],
  ["wrong result", { result: "Boolean" }, /TS2322/],
  ["missing export", { name: "absent" }, /TS2305/],
  ["missing package", { specifier: "@fixture/missing" }, /TS2307/],
] as const) {
  test(`rejects a ${label}`, () => {
    assert.throws(() => compileImport(import.meta.dirname, { ...nanoid, ...change }), diagnostic)
  })
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "purs-npm-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binding: NpmImport = { ...nanoid, specifier: "./lib.mjs", name: "read" }
  return {
    dir,
    declare(signature: string) {
      writeFileSync(join(dir, "lib.d.mts"), `export declare function read${signature};\n`)
    },
    compile: () => compileImport(dir, binding),
  }
}

test("rechecks an unchanged contract after a declaration-only upgrade", t => {
  const lib = fixture(t)
  lib.declare("(id: number): string")
  lib.compile()
  lib.declare("(id: number): string | undefined")
  assert.throws(lib.compile, /TS2322.*undefined/)
})

test("rejects explicit any on parameters and results", t => {
  const lib = fixture(t)
  lib.declare("(id: any): string")
  assert.throws(lib.compile, /parameter 'id'.*any/)
  lib.declare("(id: number): any")
  assert.throws(lib.compile, /untyped result/)
})

test("does not infer a free type parameter from the expected return type", t => {
  const lib = fixture(t)
  lib.declare("<T>(id: number): T")
  assert.throws(lib.compile, /TS2322.*unknown/)
})

test("delays the call until Effect runs and repeats it for every execution", async t => {
  const lib = fixture(t)
  lib.declare("(id: number): string")
  writeFileSync(join(lib.dir, "lib.mjs"), `
    export let calls = 0
    export function read(id) { return id + ":" + ++calls }
  `)
  writeFileSync(join(lib.dir, "adapter.mjs"), lib.compile())
  const { read } = await import(pathToFileURL(join(lib.dir, "adapter.mjs")).href)
  const counter = await import(pathToFileURL(join(lib.dir, "lib.mjs")).href)
  const action = read(5)
  assert.equal(counter.calls, 0)
  assert.equal(action(), "5:1")
  assert.equal(action(), "5:2")
})

test("applies curried arguments together in their original order", async t => {
  const { dir, declare } = fixture(t)
  declare("(key: string, n: number): string")
  writeFileSync(join(dir, "lib.mjs"), "export function read(key, n) { return key.repeat(n) }")
  const js = compileImport(dir, {
    specifier: "./lib.mjs", name: "read", args: ["String", "Int"], result: "String",
  })
  writeFileSync(join(dir, "adapter.mjs"), js)
  const { read } = await import(pathToFileURL(join(dir, "adapter.mjs")).href)
  assert.equal(read("ab")(3)(), "ababab")
})
