// Run with: node --test snapshot.test.ts
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test, type TestContext } from "node:test"
import ts from "typescript"
import { NpmProject, type ProjectSnapshot } from "./project.ts"

const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  strict: true,
  types: [],
  noEmitOnError: true,
}

// A fixed timestamp, so edits leave modification times unchanged.
const stamp = new Date("2026-01-01T00:00:00Z")

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  fs.utimesSync(file, stamp, stamp)
}

function fixture(t: TestContext): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "npm-snapshot-")))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

const manifest = {
  name: "alpha",
  version: "1.0.0",
  type: "module",
  exports: { ".": { types: "./index.d.ts", default: "./index.js" } },
}

function writeAlpha(dir: string, declaration = "export declare function hello(): string\n"): void {
  write(path.join(dir, "package.json"), JSON.stringify(manifest))
  write(path.join(dir, "index.d.ts"), `export { hello } from "./more.js"\n`)
  write(path.join(dir, "more.d.ts"), declaration)
  write(path.join(dir, "index.js"), `export { hello } from "./more.js"\n`)
  write(path.join(dir, "more.js"), `export const hello = () => "hello"\n`)
}

const source = `import { hello as $t0 } from "alpha"\nexport const x: string = $t0()\n`

// Check a batch as the compiler worker does, then capture it as JSON.
function check(project: NpmProject, dir: string, text = source): { snapshot: unknown, program: ts.Program } {
  const file = path.join(dir, "__purs_npm.mts")
  const root = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true)
  const program = project.createProgram(file, root, options)
  assert.deepEqual(ts.getPreEmitDiagnostics(program, root).map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")), [])
  assert.deepEqual(project.resolutionErrors(program, root), [])
  const snapshot = project.capture(program)
  assert.ok(snapshot)
  return { snapshot: JSON.parse(JSON.stringify(snapshot)), program }
}

const current = (snapshot: unknown) => new NpmProject().isCurrent(snapshot)

test("round-trips through JSON into a new project", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const { snapshot } = check(new NpmProject(), path.join(root, "output/A"))
  assert.equal(current(snapshot), true)
  assert.equal(current(JSON.parse(JSON.stringify(snapshot))), true)

  const { probes, runtime } = snapshot as ProjectSnapshot
  const files = probes.map(([kind, file]) => `${kind} ${file}`)
  // Transitive declarations, libraries and the manifest, as hashes only.
  assert.ok(files.includes(`read ${path.join(alpha, "more.d.ts")}`))
  assert.ok(files.includes(`read ${path.join(alpha, "package.json")}`))
  assert.ok(files.some(file => /^read .*lib\.es2022\.d\.ts$/.test(file)))
  // Negative probes: the node_modules directories nearer the output.
  assert.ok(probes.some(([kind, file, value]) =>
    kind === "directory" && file === path.join(root, "output/node_modules") && value === false))
  assert.doesNotMatch(JSON.stringify(snapshot), /declare function/)
  assert.deepEqual(runtime, [{ specifier: "alpha", types: path.join(alpha, "index.d.ts"), file: path.join(alpha, "index.js"), root: alpha }])
})

test("captures every input of a warm batch", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const project = new NpmProject()
  check(project, path.join(root, "output/A"))
  const parsed = project.stats.sourceFilesParsed
  const { snapshot } = check(project, path.join(root, "output/B"))
  assert.equal(project.stats.sourceFilesParsed, parsed)
  assert.ok(project.stats.resolutionsReused > 0)
  assert.equal(current(snapshot), true)

  // A transitive declaration the warm batch reused from memory.
  write(path.join(alpha, "more.d.ts"), "export declare function hello(): number\n")
  assert.equal(current(snapshot), false)
})

test("misses after content and manifest edits with an identical mtime", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const { snapshot } = check(new NpmProject(), path.join(root, "output/A"))

  const declaration = path.join(alpha, "more.d.ts")
  const original = fs.readFileSync(declaration, "utf8")
  write(declaration, original.replace("string", "String"))
  assert.equal(current(snapshot), false)
  write(declaration, original)
  assert.equal(current(snapshot), true)

  write(path.join(alpha, "package.json"), JSON.stringify({ ...manifest, version: "1.0.1" }))
  assert.equal(current(snapshot), false)
})

test("misses when resolution changes", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const { snapshot } = check(new NpmProject(), path.join(root, "output/A"))

  // A nearer copy, even one without declarations.
  const nearer = path.join(root, "output/node_modules/alpha")
  write(path.join(nearer, "package.json"), JSON.stringify({ name: "alpha", version: "2.0.0", type: "module", main: "index.js" }))
  write(path.join(nearer, "index.js"), "export const hello = () => 2\n")
  assert.equal(current(snapshot), false)
  fs.rmSync(path.join(root, "output/node_modules"), { recursive: true })
  assert.equal(current(snapshot), true)

  fs.rmSync(alpha, { recursive: true })
  assert.equal(current(snapshot), false)
})

test("misses when a symlink is redirected to an identical package", t => {
  const root = fixture(t)
  const first = path.join(root, "store/first/alpha")
  const second = path.join(root, "store/second/alpha")
  writeAlpha(first)
  writeAlpha(second)
  const link = path.join(root, "node_modules/alpha")
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync(first, link, "dir")
  const { snapshot } = check(new NpmProject(), path.join(root, "output/A"))
  assert.equal(current(snapshot), true)

  fs.rmSync(link)
  fs.symlinkSync(second, link, "dir")
  assert.equal(current(snapshot), false)
})

test("misses when the runtime JavaScript is deleted or retargeted", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const { snapshot } = check(new NpmProject(), path.join(root, "output/A"))
  const runtime = path.join(alpha, "index.js")

  // Declarations are unchanged, so only Node.js resolution notices.
  fs.rmSync(runtime)
  assert.equal(current(snapshot), false)
  write(runtime, `export { hello } from "./more.js"\n`)
  assert.equal(current(snapshot), true)

  // The same path now leads into another package.
  const other = path.join(root, "packages/other/index.js")
  write(path.join(root, "packages/other/package.json"), JSON.stringify({ name: "other", version: "1.0.0" }))
  write(other, `export const hello = () => "other"\n`)
  fs.rmSync(runtime)
  fs.symlinkSync(other, runtime)
  assert.equal(current(snapshot), false)
})

test("keeps the virtual root semantics of an output directory that does not exist", t => {
  const root = fixture(t)
  writeAlpha(path.join(root, "node_modules/alpha"))
  const output = path.join(root, "output/Missing")
  const { snapshot } = check(new NpmProject(), output)
  assert.equal((snapshot as ProjectSnapshot).root, path.join(output, "__purs_npm.mts"))

  // Creating the output directory itself is not a change.
  fs.mkdirSync(output, { recursive: true })
  assert.equal(current(snapshot), true)
  write(path.join(output, "node_modules/alpha/package.json"), JSON.stringify(manifest))
  assert.equal(current(snapshot), false)
})

test("does not run package code to validate", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const marker = path.join(root, "ran")
  write(path.join(alpha, "index.js"), `import fs from "node:fs"\nfs.writeFileSync(${JSON.stringify(marker)}, "ran")\nexport const hello = () => ""\n`)
  const { snapshot } = check(new NpmProject(), path.join(root, "output/A"))
  assert.equal(current(snapshot), true)
  assert.equal(fs.existsSync(marker), false)
})

test("captures only verified programs of this project", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const project = new NpmProject()
  const file = path.join(root, "output/A/__purs_npm.mts")
  const text = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true)
  const program = project.createProgram(file, text, options)
  // Before resolutionErrors, and from another project.
  assert.equal(project.capture(program), undefined)
  project.resolutionErrors(program, text)
  assert.equal(new NpmProject().capture(program), undefined)
  assert.ok(project.capture(program))

  fs.rmSync(path.join(alpha, "index.js"))
  assert.equal(project.resolutionErrors(program, text).length, 1)
  assert.equal(project.capture(program), undefined)
})

test("rejects malformed snapshots", t => {
  const root = fixture(t)
  writeAlpha(path.join(root, "node_modules/alpha"))
  const { snapshot } = check(new NpmProject(), path.join(root, "output/A"))
  const valid = snapshot as ProjectSnapshot
  const variants: unknown[] = [
    undefined, null, 1, "snapshot", [], {},
    { ...valid, format: "npm-project-snapshot/0" },
    { ...valid, root: "relative/__purs_npm.mts" },
    { ...valid, caseSensitive: !valid.caseSensitive },
    { ...valid, probes: [...valid.probes, ["exists", "/a", true]] },
    { ...valid, probes: [...valid.probes, ["file", "relative", true]] },
    { ...valid, probes: [...valid.probes, ["file", "/a", "yes"]] },
    { ...valid, probes: [...valid.probes, ["realpath", "/a", null]] },
    { ...valid, probes: [...valid.probes, ["file", "/a", true, "extra"]] },
    { ...valid, probes: valid.probes.map(([kind, file, value]) => kind === "read" && value ? [kind, file, "0".repeat(22)] : [kind, file, value]) },
    { ...valid, runtime: [{ specifier: "alpha" }] },
    { ...valid, runtime: valid.runtime.map(entry => ({ ...entry, root: path.dirname(entry.root) })) },
    // Declarations outside the runtime package.
    { ...valid, runtime: valid.runtime.map(entry => ({ ...entry, types: path.join(root, "types/index.d.ts") })) },
    JSON.parse(JSON.stringify(valid).replace(/"read",/, `"reads",`)),
  ]
  variants.forEach((variant, i) => assert.equal(current(variant), false, `variant ${i}`))
  assert.equal(current(valid), true)
})
