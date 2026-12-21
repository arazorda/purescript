// Run with: node --test symbols.test.ts
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test, type TestContext } from "node:test"
import { NpmProject } from "./project.ts"
import { lookupSymbols, type NpmSymbol, type SymbolQuery } from "./symbols.ts"

// A fixed timestamp, so edits leave modification times unchanged.
const stamp = new Date("2026-01-01T00:00:00Z")

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  fs.utimesSync(file, stamp, stamp)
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

function writeFixture(root: string, version = "1.0.0", declarations = indexDeclarations): string {
  const dir = path.join(root, "node_modules/fixture")
  write(path.join(dir, "package.json"), JSON.stringify({
    name: "fixture",
    version,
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
  writeFixture(root, "1.0.0", `
    export type { helper } from "./more.js"
    export type * from "./star.js"
    export { helper as available } from "./more.js"
  `)
  const project = new NpmProject()
  assert.deepEqual(names(lookup(project, root, { specifier: "fixture" })), ["available"])
})

test("filters by case-sensitive prefix, exact identifier and limit", t => {
  const root = fixture(t)
  writeFixture(root)
  const project = new NpmProject()
  assert.deepEqual(names(lookup(project, root, { specifier: "fixture", prefix: "g" })), ["greet"])
  assert.deepEqual(names(lookup(project, root, { specifier: "fixture", prefix: "G" })), [])
  assert.deepEqual(names(lookup(project, root, { specifier: "fixture", identifier: "pick" })), ["pick"])
  assert.deepEqual(names(lookup(project, root, { specifier: "fixture", identifier: "pic" })), [])
  assert.deepEqual(names(lookup(project, root, { specifier: "fixture", identifier: "notCallable" })), [])
  assert.deepEqual(names(lookup(project, root, { specifier: "fixture", prefix: "h", identifier: "greet" })), [])
  assert.deepEqual(names(lookup(project, root, { specifier: "fixture", limit: 2 })), ["_internal", "greet"])
  assert.deepEqual(names(lookup(project, root, { specifier: "fixture", limit: 0 })), [])
})

test("bounds the limit", t => {
  const root = fixture(t)
  const count = 600
  const declarations = Array.from({ length: count }, (_, i) =>
    `export declare function f${String(i).padStart(3, "0")}(): void\n`).join("")
  writeFixture(root, "1.0.0", declarations)
  const project = new NpmProject()
  const all = lookup(project, root, { specifier: "fixture" })
  assert.equal(all.length, 100)
  assert.deepEqual(names(all.slice(0, 2)), ["f000", "f001"])
  assert.equal(lookup(project, root, { specifier: "fixture", limit: 10_000 }).length, 500)
  assert.deepEqual(names(lookup(project, root, { specifier: "fixture", prefix: "f59" })),
    Array.from({ length: 10 }, (_, i) => `f59${i}`))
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

test("sees edited declarations, even with an identical mtime", t => {
  const root = fixture(t)
  writeFixture(root)
  const project = new NpmProject()
  assert.equal(lookup(project, root, { specifier: "fixture", identifier: "greet" })[0]!.type, "(name: string) => string")
  writeFixture(root, "1.0.0", indexDeclarations
    .replace("greet(name: string): string", "greet(name: number): number")
    .replace("export declare const notCallable: number", "export declare function added(): void"))
  assert.equal(lookup(project, root, { specifier: "fixture", identifier: "greet" })[0]!.type, "(name: number) => number")
  assert.deepEqual(names(lookup(project, root, { specifier: "fixture", prefix: "a" })), ["added"])
})

test("keeps workspaces apart in one project", t => {
  const first = fixture(t)
  const second = fixture(t)
  writeFixture(first)
  const secondDir = writeFixture(second, "2.0.0", "/** Version two. */\nexport declare function greet(): number\n")
  const project = new NpmProject()
  for (let round = 0; round < 2; round++) {
    assert.equal(lookup(project, first, { specifier: "fixture", identifier: "greet" })[0]!.type, "(name: string) => string")
    const [greet] = lookup(project, second, { specifier: "fixture", identifier: "greet" })
    assert.equal(greet!.type, "() => number")
    assert.equal(greet!.definedAt?.name, path.join(secondDir, "index.d.ts"))
  }
})

test("reports packages it cannot index", t => {
  const root = fixture(t)
  const dir = writeFixture(root)
  const project = new NpmProject()
  const at = path.join(root, "output/Main")
  assert.match((lookupSymbols(project, at, { specifier: "node:fs" }) as { error: string }).error, /Unsupported specifier/)
  assert.match((lookupSymbols(project, at, { specifier: " fixture" }) as { error: string }).error, /Invalid package specifier/)
  assert.match((lookupSymbols(project, at, { specifier: "missing" }) as { error: string }).error, /Cannot find module 'missing'/)
  // Types that Node.js would not load at runtime.
  fs.rmSync(path.join(dir, "index.js"))
  assert.match((lookupSymbols(project, at, { specifier: "fixture" }) as { error: string }).error, /Cannot import 'fixture'/)
})

test("does not run package code", t => {
  const root = fixture(t)
  const dir = writeFixture(root)
  const marker = path.join(root, "ran")
  write(path.join(dir, "index.js"), `import fs from "node:fs"\nfs.writeFileSync(${JSON.stringify(marker)}, "ran")\n`)
  assert.ok(lookup(new NpmProject(), root, { specifier: "fixture" }).length > 0)
  assert.equal(fs.existsSync(marker), false)
})

test("indexes the installed marked, nanoid and zod packages", () => {
  const project = new NpmProject()
  const at = path.join(import.meta.dirname, "output/SymbolsTest")
  const find = (query: SymbolQuery) => {
    const response = lookupSymbols(project, at, query)
    if ("error" in response) assert.fail(response.error)
    return response.symbols
  }

  const [parse] = find({ specifier: "marked", identifier: "parse" })
  assert.match(parse!.type, /\(src: string, options: MarkedOptions<ParserOutput, RendererOutput> & \{ async: false; \}\): NoInfer<ParserOutput>/)
  assert.match(parse!.documentation ?? "", /markdown/i)
  assert.match(parse!.definedAt!.name, /node_modules\/marked\/.*\.d\.ts$/)

  assert.deepEqual(names(find({ specifier: "nanoid" })).filter(name => name.startsWith("nano")), ["nanoid"])
  assert.match(find({ specifier: "nanoid", identifier: "customAlphabet" })[0]!.documentation ?? "", /@param alphabet/)

  const zod = find({ specifier: "zod", prefix: "o" })
  assert.ok(names(zod).includes("object"))
  assert.ok(names(zod).every(name => name.startsWith("o")))
  assert.match(zod.find(symbol => symbol.name === "object")!.definedAt!.name, /node_modules\/zod\//)
  // The namespace object is not itself callable.
  assert.deepEqual(find({ specifier: "zod", identifier: "z" }), [])
  assert.equal(find({ specifier: "zod/v4", identifier: "string" }).length, 1)
})
