// Run with: node --test symbols.test.ts
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test, type TestContext } from "node:test"
import { NpmProject } from "./project.ts"
import { lookupSymbols, type NpmSymbol, type SymbolQuery } from "./symbols.ts"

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

function writeFixture(root: string, declarations = indexDeclarations): string {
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
  return dir
}

function lookup(project: NpmProject, root: string, query: SymbolQuery): NpmSymbol[] {
  const response = lookupSymbols(project, path.join(root, "output/Main"), query)
  if ("error" in response) assert.fail(response.error)
  return response.symbols
}

const names = (symbols: readonly NpmSymbol[]) => symbols.map(symbol => symbol.name)

test("lists named callable exports in name order, including re-exports", t => {
  const root = fixture(t)
  writeFixture(root)
  const symbols = lookup(new NpmProject(), root, { specifier: "fixture" })
  // Not values, not callable, constructors, uppercase, PureScript keywords and
  // the default export are left out.
  assert.deepEqual(names(symbols), ["_internal", "greet", "helper", "pick", "starred"])
})

test("omits callable declarations re-exported only as types", t => {
  const root = fixture(t)
  writeFixture(root, `
    export type { helper } from "./more.js"
    export type * from "./star.js"
    export { helper as available } from "./more.js"
  `)
  const project = new NpmProject()
  assert.deepEqual(names(lookup(project, root, { specifier: "fixture" })), ["available"])
})

test("describes types, overloads, documentation and declarations", t => {
  const root = fixture(t)
  const dir = writeFixture(root)
  const project = new NpmProject()
  const [greet] = lookup(project, root, { specifier: "fixture", identifier: "greet" })
  assert.deepEqual(greet, {
    name: "greet",
    type: "(name: string) => string",
    documentation: "Greets someone.\n@param name Who to greet.\n@returns A greeting.",
    definedAt: { name: path.join(dir, "index.d.ts"), start: [6, 1], end: [6, 52] },
  })

  const [pick] = lookup(project, root, { specifier: "fixture", identifier: "pick" })
  assert.equal(pick!.type, "{ (a: string): string; (a: number, b?: boolean | undefined): number }")
  // Each overload keeps its own documentation.
  assert.equal(pick!.documentation, "Picks a string.\nPicks a number.")
  assert.deepEqual(pick!.definedAt?.start, [8, 1])

  // A re-export jumps to the original declaration.
  const [helper] = lookup(project, root, { specifier: "fixture", identifier: "helper" })
  assert.equal(helper!.documentation, "Helps with a number.")
  assert.deepEqual(helper!.definedAt, { name: path.join(dir, "more.d.ts"), start: [2, 1], end: [2, 50] })

  const [starred] = lookup(project, root, { specifier: "fixture", identifier: "starred" })
  assert.equal(starred!.type, "(x: string) => boolean")
  assert.equal(starred!.documentation, undefined)
  assert.equal(starred!.definedAt?.name, path.join(dir, "star.d.ts"))
})
