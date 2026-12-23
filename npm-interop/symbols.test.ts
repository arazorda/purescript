import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test, type TestContext } from "node:test"
import { NpmProject } from "./project.ts"
import { lookup } from "./symbols.ts"

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

function fixture(t: TestContext): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "npm-symbols-")))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

const indexDeclarations = `/**
 * Greets someone.
 * @param name Who to greet.
 * @returns A greeting.
 */
export declare function greet(name: string): string
/** Picks a string. */
export declare function pick(a: string): string
/** Picks a number. */
export declare function pick(a: number, b?: boolean): number
export { helper } from "./more.js"
export * from "./star.js"
export declare const notCallable: number
export declare class Widget { constructor(size: number) }
export declare const widget: typeof Widget
export interface Shape { x: number }
export declare const Upper: () => void
export declare const data: () => void
export declare const _internal: () => void
export declare namespace grouped { function inner(): void }
declare function fallback(): void
export default fallback
`

function writeFixture(root: string, declarations = indexDeclarations): void {
  const dir = path.join(root, "node_modules/fixture")
  write(path.join(dir, "package.json"), JSON.stringify({
    name: "fixture",
    version: "1.0.0",
    type: "module",
    exports: { ".": { types: "./index.d.ts", default: "./index.js" } },
  }))
  write(path.join(dir, "index.d.ts"), declarations)
  write(path.join(dir, "more.d.ts"), "/** Helps with a number. */\nexport declare function helper(x: number): number\n")
  write(path.join(dir, "star.d.ts"), "export declare const starred: (x: string) => boolean\n")
  write(path.join(dir, "index.js"), "export const greet = name => `hi ${name}`\n")
}

function names(root: string): string[] {
  const response = lookup(new NpmProject(), path.join(root, "output/Main"), "fixture", "")
  assert.ok(response.tag === "symbols", JSON.stringify(response))
  return response.symbols.map(symbol => symbol.name)
}

test("lists named callable exports in name order, including re-exports", t => {
  const root = fixture(t)
  writeFixture(root)
  // Not values, not callable, constructors and uppercase names are left out.
  assert.deepEqual(names(root), ["_internal", "data", "default", "greet", "helper", "pick", "starred"])
})

test("omits callable declarations re-exported only as types", t => {
  const root = fixture(t)
  writeFixture(root, `
    export type { helper } from "./more.js"
    export type * from "./star.js"
    export { helper as available } from "./more.js"
  `)
  assert.deepEqual(names(root), ["available"])
})

test("resolves default exports for ESM/CJS packages and symbols for node:crypto", t => {
  const root = fixture(t)
  const dual = path.join(root, "node_modules/dual")
  write(path.join(dual, "package.json"), JSON.stringify({
    name: "dual",
    exports: {
      ".": {
        import: { types: "./index.d.mts", default: "./index.mjs" },
        require: { types: "./index.d.cts", default: "./index.cjs" },
      },
    },
  }))
  write(path.join(dual, "index.d.mts"), "declare const run: (n: number) => string; export default run; export declare function helper(): void")
  write(path.join(dual, "index.d.cts"), "export declare function cjsOnly(): void")
  const cjs = path.join(root, "node_modules/cjs-fn")
  write(path.join(cjs, "package.json"), JSON.stringify({ name: "cjs-fn", main: "./index.js", types: "./index.d.ts" }))
  write(path.join(cjs, "index.d.ts"), "declare function fn(x: string): number; export = fn;")
  const project = new NpmProject()
  const out = path.join(root, "output/Main")
  const dualRes = lookup(project, out, "dual", "")
  assert.ok(dualRes.tag === "symbols", JSON.stringify(dualRes))
  assert.deepEqual(dualRes.symbols.map(s => s.name), ["default", "helper"])
  const cjsRes = lookup(project, out, "cjs-fn", "")
  assert.ok(cjsRes.tag === "symbols", JSON.stringify(cjsRes))
  assert.deepEqual(cjsRes.symbols.map(s => s.name), ["default"])
  fs.mkdirSync(path.join(root, "node_modules/@types"), { recursive: true })
  fs.symlinkSync(path.join(import.meta.dirname, "node_modules/@types/node"), path.join(root, "node_modules/@types/node"), "dir")
  const cryptoRes = lookup(project, out, "node:crypto", "createH")
  assert.ok(cryptoRes.tag === "symbols", JSON.stringify(cryptoRes))
  assert.deepEqual(cryptoRes.symbols.map(s => s.name), ["createHash", "createHmac"])
})

test("resolves node:* symbols from package-local @types/node via sourceDirectory", t => {
  const root = fixture(t)
  const sourceDir = path.join(root, "apps/web/src/Server")
  const out = path.join(root, "output/Server.Crypto")
  fs.mkdirSync(sourceDir, { recursive: true })
  fs.mkdirSync(path.join(root, "apps/web/node_modules/@types"), { recursive: true })
  fs.symlinkSync(path.join(import.meta.dirname, "node_modules/@types/node"), path.join(root, "apps/web/node_modules/@types/node"), "dir")
  const project = new NpmProject()
  const withoutSource = lookup(project, out, "node:crypto", "createH")
  assert.equal(withoutSource.tag, "failed")
  const withSource = lookup(project, out, "node:crypto", "createH", sourceDir)
  assert.ok(withSource.tag === "symbols", JSON.stringify(withSource))
  assert.deepEqual(withSource.symbols.map(s => s.name), ["createHash", "createHmac"])
})
