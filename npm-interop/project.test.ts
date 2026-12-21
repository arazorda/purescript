// Run with: node --experimental-import-meta-resolve --test project.test.ts
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test, type TestContext } from "node:test"
import ts from "typescript"
import { options } from "./checker.ts"
import { NpmProject } from "./project.ts"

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

function writeAlpha(dir: string): void {
  writePackage(dir, alphaManifest, {
    "index.d.ts": `export { hello } from "./more.js"\n`,
    "more.d.ts": "export declare function hello(): string\n",
    "index.js": `export { hello } from "./more.js"\n`,
    "more.js": `export const hello = () => "hello"\n`,
    "sub/index.d.ts": "export declare const sub: string\n",
    "sub/index.js": `export const sub = "sub"\n`,
  })
}

const helloSource = `import { hello as $t0 } from "alpha"\nexport const x: string = $t0()\n`

function batch(project: NpmProject, dir: string, text: string) {
  const file = path.join(dir, "__purs_npm.mts")
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true)
  const program = project.createProgram(file, source, options)
  const diagnostics = ts.getPreEmitDiagnostics(program, source)
    .map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
  return { program, diagnostics, errors: () => project.resolutionErrors(program, source) }
}

test("reparses a declaration whose content changed with an identical mtime and size", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const project = new NpmProject()
  assert.deepEqual(batch(project, path.join(root, "output/A"), helloSource).diagnostics, [])

  write(path.join(alpha, "more.d.ts"), "export declare function hello(): number\n")
  const { diagnostics } = batch(project, path.join(root, "output/A"), helloSource)
  assert.match(diagnostics.join("\n"), /Type 'number' is not assignable to type 'string'/)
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

function capture(project: NpmProject, dir: string) {
  const { program, diagnostics, errors } = batch(project, dir, helloSource)
  assert.deepEqual(diagnostics, [])
  assert.deepEqual(errors(), [])
  return { snapshot: project.capture(program) }
}

const current = (snapshot: ReturnType<NpmProject["capture"]>) => new NpmProject().isCurrent(snapshot)

test("captures every input of a warm batch", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const project = new NpmProject()
  capture(project, path.join(root, "output/A"))
  const { snapshot } = capture(project, path.join(root, "output/B"))
  assert.equal(current(snapshot), true)

  // A transitive declaration the warm batch reused from memory.
  write(path.join(alpha, "more.d.ts"), "export declare function hello(): number\n")
  assert.equal(current(snapshot), false)
})

test("misses when resolution changes", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  const { snapshot } = capture(new NpmProject(), path.join(root, "output/A"))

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

test("misses when the runtime JavaScript is deleted or retargeted", t => {
  const root = fixture(t)
  const alpha = path.join(root, "node_modules/alpha")
  writeAlpha(alpha)
  // Keep the first target alive. A cache keyed by its physical path
  // alone would miss both deletion and retargeting of the export link.
  const runtime = path.join(alpha, "index.js")
  fs.renameSync(runtime, path.join(alpha, "original.js"))
  fs.symlinkSync("original.js", runtime)
  const { snapshot } = capture(new NpmProject(), path.join(root, "output/A"))
  assert.equal(current(snapshot), true)

  fs.rmSync(runtime)
  assert.equal(current(snapshot), false)
  fs.symlinkSync("original.js", runtime)
  assert.equal(current(snapshot), true)

  // The same path now leads into another package.
  const other = path.join(root, "packages/other/index.js")
  write(path.join(root, "packages/other/package.json"), JSON.stringify({ name: "other", version: "1.0.0" }))
  write(other, `export const hello = () => "other"\n`)
  fs.rmSync(runtime)
  fs.symlinkSync(other, runtime)
  assert.equal(current(snapshot), false)
})
