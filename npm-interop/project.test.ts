// Run with: node --experimental-import-meta-resolve --test project.test.ts
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test, type TestContext } from "node:test"
import ts from "typescript"
import { NpmProject, type NpmProjectStats } from "./project.ts"

const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  strict: true,
  types: [],
  skipLibCheck: true,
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
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "npm-project-")))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function writePackage(dir: string, manifest: object, files: Record<string, string>): void {
  write(path.join(dir, "package.json"), JSON.stringify(manifest))
  for (const [name, text] of Object.entries(files)) write(path.join(dir, name), text)
}

const alphaManifest = {
  name: "alpha",
  version: "1.0.0",
  type: "module",
  exports: {
    ".": { types: "./index.d.ts", default: "./index.js" },
    "./sub": { types: "./sub/index.d.ts", default: "./sub/index.js" },
  },
}

function writeAlpha(dir: string, manifest: object = alphaManifest): void {
  writePackage(dir, manifest, {
    "index.d.ts": `export { hello } from "./more.js"\n`,
    "more.d.ts": "export declare function hello(): string\n",
    "index.js": `export { hello } from "./more.js"\n`,
    "more.js": `export const hello = () => "hello"\n`,
    "sub/index.d.ts": "export declare const sub: string\n",
    "sub/index.js": `export const sub = "sub"\n`,
  })
}

const helloSource = `import { hello as $t0 } from "alpha"\nexport const x: string = $t0()\n`

function batch(project: NpmProject, dir: string, text: string, compilerOptions = options) {
  const file = path.join(dir, "__purs_npm.mts")
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true)
  const program = project.createProgram(file, source, compilerOptions)
  const diagnostics = ts.getPreEmitDiagnostics(program, source)
    .map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
  return { program, source, diagnostics, errors: () => project.resolutionErrors(program, source) }
}

function delta(before: NpmProjectStats, after: NpmProjectStats): Record<string, number> {
  return Object.fromEntries(Object.entries(after).map(([key, value]) => [key, value - before[key as keyof NpmProjectStats]]))
}

test("reuses parsed files and resolutions across output directories", t => {
  const root = fixture(t)
  writeAlpha(path.join(root, "node_modules/alpha"))
  const project = new NpmProject()

  const first = batch(project, path.join(root, "output/A"), helloSource)
  assert.deepEqual(first.diagnostics, [])
  const cold = project.stats
  assert.ok(cold.sourceFilesParsed > 2)

  const before = project.stats
  const second = batch(project, path.join(root, "output/B"), helloSource)
  assert.deepEqual(second.diagnostics, [])
  const warm = delta(before, project.stats)
  assert.equal(warm.sourceFilesParsed, 0)
  assert.equal(warm.sourceFilesReused, cold.sourceFilesParsed)
  // Only the import from the new output directory resolves again.
  assert.equal(warm.resolutionsComputed, 1)
  assert.ok(warm.resolutionsReused >= 1)

  const again = project.stats
  batch(project, path.join(root, "output/A"), helloSource)
  assert.equal(delta(again, project.stats).resolutionsComputed, 0)
  assert.equal(delta(again, project.stats).sourceFilesParsed, 0)
})

test("prefers the virtual source, even where no directory exists", t => {
  const root = fixture(t)
  writeAlpha(path.join(root, "node_modules/alpha"))
  write(path.join(root, "output/V/__purs_npm.mts"), `export const broken: number = "not a number"\n`)
  const project = new NpmProject()
  for (const dir of ["output/V", "output/Missing/Deeper"]) {
    const { program, source, diagnostics, errors } = batch(project, path.join(root, dir), helloSource)
    assert.equal(program.getSourceFile(source.fileName), source)
    assert.deepEqual(diagnostics, [])
    assert.deepEqual(errors(), [])
  }
  assert.equal(fs.existsSync(path.join(root, "output/Missing")), false)
})

test("reparses a declaration whose content changed with an identical mtime and size", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const project = new NpmProject()
  assert.deepEqual(batch(project, path.join(root, "output/A"), helloSource).diagnostics, [])

  write(path.join(alpha, "more.d.ts"), "export declare function hello(): number\n")
  const before = project.stats
  const { diagnostics } = batch(project, path.join(root, "output/A"), helloSource)
  assert.match(diagnostics.join("\n"), /Type 'number' is not assignable to type 'string'/)
  const changed = delta(before, project.stats)
  assert.equal(changed.sourceFilesChanged, 1)
  assert.equal(changed.sourceFilesParsed, 1)
})

test("resolves again after a manifest change with an identical mtime and size", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  write(path.join(alpha, "other.d.ts"), "export declare function hello(): boolean\n")
  const project = new NpmProject()
  assert.deepEqual(batch(project, path.join(root, "output/A"), helloSource).diagnostics, [])

  write(path.join(alpha, "package.json"), JSON.stringify({
    ...alphaManifest,
    exports: { ...alphaManifest.exports, ".": { types: "./other.d.ts", default: "./index.js" } },
  }))
  const before = project.stats
  const { diagnostics } = batch(project, path.join(root, "output/A"), helloSource)
  assert.match(diagnostics.join("\n"), /Type 'boolean' is not assignable to type 'string'/)
  assert.ok(delta(before, project.stats).resolutionsChanged >= 1)
})

test("resolves again when a package moves behind a symlink", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const project = new NpmProject()
  assert.deepEqual(batch(project, path.join(root, "output/A"), helloSource).diagnostics, [])

  // The same manifest, now in a store behind a symlink, with other types.
  const stored = path.join(root, "store/alpha@1.0.0/node_modules/alpha")
  fs.mkdirSync(path.dirname(stored), { recursive: true })
  fs.renameSync(alpha, stored)
  write(path.join(stored, "more.d.ts"), "export declare function hello(): number\n")
  fs.symlinkSync(stored, alpha, "dir")

  const before = project.stats
  const moved = batch(project, path.join(root, "output/A"), helloSource)
  assert.match(moved.diagnostics.join("\n"), /Type 'number' is not assignable to type 'string'/)
  assert.ok(delta(before, project.stats).resolutionsChanged >= 1)
  assert.ok(moved.program.getSourceFiles().some(file => file.fileName.startsWith(stored)))
  // Both resolutions follow the symlink to the same physical package.
  assert.deepEqual(moved.errors(), [])
})

test("keeps parsed files apart for different compiler options", t => {
  const root = fixture(t)
  writeAlpha(path.join(root, "node_modules/alpha"))
  const project = new NpmProject()
  batch(project, path.join(root, "output/A"), helloSource)
  const before = project.stats
  batch(project, path.join(root, "output/A"), helloSource, { ...options, strict: false })
  const changed = delta(before, project.stats)
  assert.ok(changed.sourceFilesParsed > 0)
  assert.equal(changed.sourceFilesReused, 0)
  assert.ok(changed.resolutionsComputed > 0)
})

test("stays within its cache limits", t => {
  const root = fixture(t)
  writeAlpha(path.join(root, "node_modules/alpha"))
  const project = new NpmProject({ sourceFiles: 2, resolutions: 1 })
  const { diagnostics } = batch(project, path.join(root, "output/A"), helloSource)
  assert.deepEqual(diagnostics, [])
  const { cachedSourceFiles, cachedResolutions, evictions } = project.stats
  assert.ok(cachedSourceFiles <= 2)
  assert.ok(cachedResolutions <= 1)
  assert.ok(evictions > 0)

  const small = new NpmProject({ sourceText: 1, resolutions: 0 })
  batch(small, path.join(root, "output/A"), helloSource)
  assert.equal(small.stats.cachedSourceFiles, 0)
  assert.equal(small.stats.cachedSourceText, 0)
  assert.equal(small.stats.cachedResolutions, 0)
})

test("accepts runtime resolution of the checked package, subpaths and linked workspaces", t => {
  const root = fixture(t)
  writeAlpha(path.join(root, "node_modules/alpha"))
  const gamma = path.join(root, "packages/gamma")
  writePackage(gamma, { name: "gamma", version: "0.1.0", type: "module", exports: { ".": { types: "./gamma.d.ts", import: "./gamma.js" } } }, {
    "gamma.d.ts": "export declare const gamma: number\n",
    "gamma.js": "export const gamma = 1\n",
  })
  fs.symlinkSync(gamma, path.join(root, "node_modules/gamma"), "dir")
  const project = new NpmProject()
  const { diagnostics, errors } = batch(project, path.join(root, "output/A"), [
    `import { hello as $t0 } from "alpha"`,
    `import { sub as $t1 } from "alpha/sub"`,
    `import { gamma as $t2 } from "gamma"`,
    `export const x: string = $t0() + $t1 + $t2`,
  ].join("\n"))
  assert.deepEqual(diagnostics, [])
  assert.deepEqual(errors(), [])
})

test("leaves imports TypeScript cannot resolve to its diagnostics", t => {
  const root = fixture(t)
  const project = new NpmProject()
  const { diagnostics, errors } = batch(project, path.join(root, "output/A"), `import { a as $t0 } from "not-installed"\nexport const x = $t0\n`)
  assert.match(diagnostics.join("\n"), /Cannot find module 'not-installed'/)
  assert.deepEqual(errors(), [])
})

test("rejects missing runtime JavaScript", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  fs.rmSync(path.join(alpha, "index.js"))
  writePackage(path.join(root, "node_modules/beta"), { name: "beta", version: "1.0.0", type: "module", exports: { ".": { types: "./index.d.ts" } } }, {
    "index.d.ts": "export declare const beta: number\n",
  })
  const project = new NpmProject()
  const { diagnostics, errors } = batch(project, path.join(root, "output/A"), `${helloSource}import { beta as $t1 } from "beta"\nexport const y = $t1\n`)
  assert.deepEqual(diagnostics, [])
  const found = errors()
  assert.deepEqual(found.map(e => e.specifier), ["alpha", "beta"])
  // Node.js may resolve an exported path without checking that it exists.
  assert.match(found[0]!.message, /its JavaScript .*alpha\/index\.js is missing|Node\.js cannot resolve it from/)
  assert.match(found[1]!.message, /Node\.js cannot resolve it from .*output\/A: .*beta/)
})

test("rejects a runtime package other than the checked one", t => {
  const root = fixture(t)
  // Types come from the outer install; Node.js finds the nearer copies first.
  for (const name of ["delta", "epsilon"]) {
    writePackage(path.join(root, "node_modules", name), { name, version: "1.0.0", type: "module", main: "index.js", types: "index.d.ts" }, {
      "index.d.ts": `export declare const ${name}: number\n`,
      "index.js": `export const ${name} = 1\n`,
    })
  }
  writePackage(path.join(root, "output/node_modules/delta"), { name: "delta", version: "2.0.0", type: "module", main: "index.js" }, {
    "index.js": "export const delta = 2\n",
  })
  writePackage(path.join(root, "output/node_modules/epsilon"), { name: "epsilon", version: "1.0.0", type: "module", main: "index.js" }, {
    "index.js": "export const epsilon = 2\n",
  })
  // Types from DefinitelyTyped are another package than the one that runs.
  writePackage(path.join(root, "node_modules/zeta"), { name: "zeta", version: "1.0.0", type: "module", main: "index.js" }, {
    "index.js": "export const zeta = 1\n",
  })
  writePackage(path.join(root, "node_modules/@types/zeta"), { name: "@types/zeta", version: "1.0.0", types: "index.d.ts" }, {
    "index.d.ts": "export declare const zeta: number\n",
  })
  const project = new NpmProject()
  const { diagnostics, errors } = batch(project, path.join(root, "output/A"), [
    `import { delta as $t0 } from "delta"`,
    `import { epsilon as $t1 } from "epsilon"`,
    `import { zeta as $t2 } from "zeta"`,
    `export const x: number = $t0 + $t1 + $t2`,
  ].join("\n"))
  assert.deepEqual(diagnostics, [])
  const found = errors()
  assert.deepEqual(found.map(e => e.specifier), ["delta", "epsilon", "zeta"])
  assert.match(found[0]!.message, /Node\.js loads delta@2\.0\.0 at .*output\/node_modules\/delta instead of delta@1\.0\.0/)
  assert.match(found[1]!.message, /Node\.js loads epsilon@1\.0\.0 at .*output\/node_modules\/epsilon instead of epsilon@1\.0\.0/)
  assert.match(found[2]!.message, /Node\.js loads zeta@1\.0\.0 at .* instead of @types\/zeta@1\.0\.0/)
})

test("resolves at runtime afresh after a manifest changes", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const project = new NpmProject()
  assert.deepEqual(batch(project, path.join(root, "output/A"), helloSource).errors(), [])

  write(path.join(alpha, "package.json"), JSON.stringify({
    ...alphaManifest,
    exports: { ...alphaManifest.exports, ".": { types: "./index.d.ts", default: "./gone.js" } },
  }))
  const found = batch(project, path.join(root, "output/A"), helloSource).errors()
  assert.deepEqual(found.map(e => e.specifier), ["alpha"])
  assert.match(found[0]!.message, /gone\.js/)
})

test("does not run package code to resolve it", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const marker = path.join(root, "ran")
  write(path.join(alpha, "index.js"), `import fs from "node:fs"\nfs.writeFileSync(${JSON.stringify(marker)}, "ran")\nexport const hello = () => "hello"\n`)
  const project = new NpmProject()
  assert.deepEqual(batch(project, path.join(root, "output/A"), helloSource).errors(), [])
  assert.equal(fs.existsSync(marker), false)
})
