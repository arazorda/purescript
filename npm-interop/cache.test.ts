import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { BatchCache } from "./cache.ts"
import { type BatchRequest } from "./checker.ts"
import { NpmProject } from "./project.ts"

const request: BatchRequest = {
  references: true,
  calls: [{ specifier: "fixture", name: "apply", args: [
    { literal: "a" }, { callback: { args: [null], result: { param: 0 }, effect: false } },
  ] }],
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "purs-cache-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const pkg = join(root, "node_modules/fixture")
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, "package.json"), JSON.stringify({
    name: "fixture", type: "module", exports: { types: "./index.d.ts", default: "./index.js" },
  }))
  writeFileSync(join(pkg, "index.d.ts"), 'export function apply(x: "a", f: (x: string) => string): string')
  writeFileSync(join(pkg, "index.js"), "throw new Error('must not run')")
  const dir = join(root, "out/Main")
  const cache = join(root, "out/.npm-cache")
  return { root, dir, cache, entry: join(cache, "Main.json") }
}

test("a fresh checker reuses the complete result without constructing a program", t => {
  const { dir, cache, entry } = fixture(t)
  const cold = new BatchCache(cache).check(dir, request, new NpmProject())
  assert.ok("js" in cold, JSON.stringify(cold))
  assert.equal(cold.cache, "miss")
  assert.deepEqual(cold.callbacks, [{ index: 0, arg: 1, args: ["String"] }])
  const project = new NpmProject()
  const warm = new BatchCache(cache)
  assert.deepEqual(warm.check(dir, request, project), { ...cold, cache: "hit" })
  assert.equal(project.stats.programs, 0)
  assert.equal(project.stats.runtimeResolutions, 1)
  const before = readFileSync(entry)
  const changed = { ...request, calls: [{ ...request.calls![0]!, args: [{ literal: "b" }, request.calls![0]!.args[1]!] }] }
  const failure = warm.check(dir, changed, project)
  assert.equal(failure.cache, "miss")
  assert.ok("errors" in failure)
  assert.deepEqual(readFileSync(entry), before)
  assert.equal(warm.check(dir, request, project).cache, "hit")
})

test("damage to the response, snapshot or JSON triggers a full check and atomic replacement", t => {
  const { dir, cache, entry } = fixture(t)
  const checker = new BatchCache(cache)
  const project = new NpmProject()
  const check = () => checker.check(dir, request, project)
  const cold = check()
  const data = JSON.parse(readFileSync(entry, "utf8"))
  for (const broken of ["{", JSON.stringify({ ...data, snapshot: {} }),
    JSON.stringify({ ...data, response: { ...data.response, js: "bad" } })]) {
    writeFileSync(entry, broken)
    assert.deepEqual(check(), cold)
    assert.equal(check().cache, "hit")
  }
  assert.equal(project.stats.programs, 4)
  assert.deepEqual(readdirSync(cache), ["Main.json"])
})

test("an output mismatch, unavailable storage or symlink never redirects cache writes", t => {
  const { root, dir, cache } = fixture(t)
  const checker = new BatchCache(cache)
  const project = new NpmProject()
  assert.equal(checker.check(join(root, "Main"), request, project).cache, "miss")
  assert.equal(existsSync(cache), false)
  mkdirSync(join(root, "out"))
  writeFileSync(cache, "unavailable")
  const result = checker.check(dir, request, project)
  assert.ok("js" in result)
  assert.equal(readFileSync(cache, "utf8"), "unavailable")
  rmSync(cache)
  symlinkSync(root, cache, "junction")
  assert.deepEqual(checker.check(dir, request, project), result)
  assert.equal(existsSync(join(root, "Main.json")), false)
})
