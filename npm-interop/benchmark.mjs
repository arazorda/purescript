// Time builds of the example modules: node benchmark.mjs [runs]
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { dependencies } from "./dependencies.ts"

const root = import.meta.dirname
const purs = process.env.PURS ?? "purs"
const runs = Number(process.argv[2] ?? 3)

const types = "node_modules/bench-fixture/index.d.ts"
const declaration = "export declare function label(id: number): string\n"
const compatible = declaration + "export declare function extra(): number\n"
const direct = readFileSync(join(root, "native/Direct.purs"), "utf8")
// Each build follows the previous one in the same workspace.
const scenarios = [
  { name: "Cold build", edit: ["Plain.purs", "module Plain where\nvalue = 0\n"] },
  { name: "Unchanged" },
  { name: "Edit plain PureScript", edit: ["Plain.purs", "module Plain where\nvalue = 1\n"] },
  { name: "Add a marked call", edit: ["Direct.purs", direct + 'bench = Marked.parse("ok", { async: false })\n'] },
  { name: "Compatible declaration edit", edit: [types, compatible] },
  { name: "Breaking declaration edit", edit: [types, declaration.replace("string", "string | undefined")], errors: 1 },
  { name: "Restore compatible declaration", edit: [types, compatible] },
].map(scenario => ({ ...scenario, times: [] }))

for (let run = 1; run <= runs; run++) {
  const cwd = mkdtempSync(join(tmpdir(), "purs-npm-bench-"))
  const write = (path, text) => writeFileSync(join(cwd, path), text)
  mkdirSync(join(cwd, "node_modules/bench-fixture"), { recursive: true })
  for (const name of ["marked", "nanoid", "zod"]) symlinkSync(join(root, "node_modules", name), join(cwd, "node_modules", name), "dir")
  write("node_modules/bench-fixture/package.json", '{ "type": "module", "main": "./index.js", "types": "./index.d.ts" }')
  write("node_modules/bench-fixture/index.js", 'export const label = id => "id:" + id')
  write(types, declaration)
  for (const name of ["Example", "Direct", "Schema", "Callbacks"]) copyFileSync(join(root, "native", name + ".purs"), join(cwd, name + ".purs"))
  write("Control.Promise.purs", "module Control.Promise where\nforeign import data Promise :: Type -> Type\ntype role Promise representational\n")
  write("Data.Either.purs", "module Data.Either where\ndata Either a b = Left a | Right b\neither :: forall a b c. (a -> c) -> (b -> c) -> Either a b -> c\neither f _ (Left a) = f a\neither _ g (Right b) = g b\n")
  write("Data.Maybe.purs", "module Data.Maybe where\ndata Maybe a = Nothing | Just a\nmaybe :: forall a b. b -> (a -> b) -> Maybe a -> b\nmaybe b _ Nothing = b\nmaybe _ f (Just a) = f a\n")
  write("Bench.purs", `module Bench where
import Effect (Effect)
import npm "bench-fixture" as Fixture
labelOf :: Int -> Effect String
labelOf n = Fixture.label(n)
`)
  for (const { edit, errors = 0, times } of scenarios) {
    if (edit) write(...edit)
    const started = performance.now()
    const { stdout, stderr } = spawnSync(purs, ["compile", "--json-errors", "--npm-worker", join(root, "worker.ts"),
      "*.purs", ...dependencies], { cwd, encoding: "utf8" })
    times.push(performance.now() - started)
    assert.equal(JSON.parse(stdout).errors.length, errors, stdout + stderr)
  }
  rmSync(cwd, { recursive: true })
}

console.table(Object.fromEntries(scenarios.map(({ name, times }) =>
  [name, { "median ms": Math.round(times.sort((a, b) => a - b)[runs >> 1]) }])))
