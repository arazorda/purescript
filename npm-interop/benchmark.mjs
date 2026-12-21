#!/usr/bin/env node
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { cpus, tmpdir, totalmem } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"

const { values: args } = parseArgs({ options: {
  runs: { type: "string", default: "3" }, copies: { type: "string", default: "1" },
  json: { type: "string" }, purs: { type: "string" }, "no-npm-cache": { type: "boolean" },
  keep: { type: "boolean" }, help: { type: "boolean" },
} })
if (args.help) {
  console.log("benchmark.mjs [--runs N] [--copies N] [--no-npm-cache] [--json FILE] [--purs PATH] [--keep]")
  process.exit(0)
}
const runs = Number(args.runs)
const copies = Number(args.copies)
const npmCache = !args["no-npm-cache"]
assert(Number.isInteger(runs) && runs > 0 && runs <= 100, "--runs must be 1 to 100")
assert(Number.isInteger(copies) && copies > 0 && copies <= 50, "--copies must be 1 to 50")

const root = import.meta.dirname
const command = args.purs ?? process.env.PURS ?? "purs"
const purs = command.includes("/") ? resolve(command) : command
const packages = ["marked", "nanoid", "zod"]
const native = ["Example", "Direct", "Schema", "Callbacks"]
const env = { ...process.env, PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) }
const { dependencies } = await import("./dependencies.ts")
const environment = {
  node: process.version, platform: process.platform, arch: process.arch, cpuModel: cpus()[0].model, totalMemoryBytes: totalmem(),
  purs: execFileSync(purs, ["--version"], { env, encoding: "utf8" }).trim(),
  spago: execFileSync("spago", ["--version"], { env, encoding: "utf8" }).trim(),
  packages: Object.fromEntries([...packages, "typescript"].map(name =>
    [name, JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version])),
}

function measure(cwd, run) {
  const write = (file, text) => writeFileSync(join(cwd, file), text)
  const metrics = join(cwd, "metrics.jsonl")
  const cacheDir = join(cwd, "output", ".npm-cache")
  const modules = []
  mkdirSync(join(cwd, "node_modules/bench-fixture"), { recursive: true })
  for (const name of packages) symlinkSync(join(root, "node_modules", name), join(cwd, "node_modules", name), "dir")
  write("node_modules/bench-fixture/package.json", JSON.stringify({
    name: "bench-fixture", type: "module", exports: { types: "./index.d.ts", default: "./index.js" },
  }))
  write("node_modules/bench-fixture/index.js", 'export const label = id => "id:" + id')
  const types = "node_modules/bench-fixture/index.d.ts"
  const declaration = "export declare function label(id: number): string\n"
  const compatible = declaration + "export declare function extra(): number\n"
  write(types, declaration)
  for (let i = 0; i < copies; i++) {
    for (const name of native) {
      const source = readFileSync(join(root, "native", name + ".purs"), "utf8")
      write(name + i + ".purs", source.replace("module " + name, "module " + name + i))
      modules.push(name + i)
    }
    write(`BenchFixture${i}.purs`, `module BenchFixture${i} (labelOf) where
import Effect (Effect)
import npm "bench-fixture" as Fixture
labelOf :: Int -> Effect String
labelOf n = Fixture.label(n)
`)
    modules.push("BenchFixture" + i)
  }

  const expected = { copies, plain: 0, fixture: "id" }
  const scenarios = []
  function build(name) {
    write("metrics.jsonl", "")
    const started = performance.now()
    const child = spawnSync(purs, ["compile", "--json-errors", "--npm-worker", join(root, "bench/worker-metrics.mjs"),
      ...(npmCache ? [] : ["--no-npm-cache"]), "*.purs", join(root, "support/**/*.purs"), ...dependencies],
      { cwd, env: { ...env, PURS_NPM_BENCH_METRICS: metrics }, encoding: "utf8", timeout: 600000, maxBuffer: 64 * 1024 * 1024 })
    const wallMs = performance.now() - started
    if (child.error) throw child.error
    const breaking = name === "dts-breaking"
    assert.equal(child.status, breaking ? 1 : 0, child.stderr + child.stdout)
    const { errors, warnings } = JSON.parse(child.stdout)
    assert.equal(errors.length, breaking ? copies : 0, child.stdout)
    for (const error of errors) {
      assert.equal(error.errorCode, "NpmImportError")
      assert.match(error.filename, /BenchFixture\d+\.purs$/)
      assert.match(error.message, /undefined/)
    }

    const replies = readFileSync(metrics, "utf8").trim().split("\n").map(line => JSON.parse(line))
    assert.deepEqual(replies.map(r => r.module).sort(), modules.sort())
    const processes = new Set(replies.map(r => r.pid)).size
    assert.equal(processes, 1)
    for (const reply of replies) {
      const fixture = reply.module.startsWith("BenchFixture")
      const changed = name === "cold" || (name === "edit-npm" && reply.module === "Direct0")
        || (fixture && (name === "dts-compatible" || breaking))
      assert.equal(reply.errors > 0, fixture && breaking)
      assert.equal(reply.cache, npmCache ? (changed ? "miss" : "hit") : undefined, name + " " + reply.module)
    }
    const cacheFiles = existsSync(cacheDir) ? readdirSync(cacheDir).length : 0
    assert.equal(cacheFiles, npmCache ? modules.length : 0)
    const hits = replies.filter(r => r.cache === "hit")
    const fresh = replies.filter(r => r.cache !== "hit" && !r.errors)
    const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0)
    const worker = {
      processes, requests: replies.length, cacheHits: hits.length, cacheMisses: npmCache ? replies.length - hits.length : 0,
      modules: Object.fromEntries(replies.map(r => [r.module, r.errors ? "error" : r.cache ?? "checked"])),
      importsTypechecked: sum(fresh, "imports"), callsTypechecked: sum(fresh, "calls"),
      callbacksTypechecked: sum(fresh, "callbacks"), callsFromCache: sum(hits, "calls"),
      peakRssBytes: Math.max(...replies.map(r => r.rss)), responseMsTotal: sum(replies, "ms"),
    }
    if (!breaking) execFileSync(process.execPath,
      [join(root, "bench/verify.mjs"), join(cwd, "output"), JSON.stringify(expected)], { cwd, encoding: "utf8", timeout: 60000 })
    scenarios.push({ name, wallMs, worker, cacheFiles, errors: errors.length, warnings: warnings.length, runtimeVerified: !breaking })
  }

  write("Plain.purs", "module Plain where\nvalue = 0\n")
  build("cold")
  build("unchanged")
  expected.plain = run
  write("Plain.purs", `module Plain where\nvalue = ${run}\n`)
  build("edit-plain")
  expected.bench = run
  write("Direct0.purs", readFileSync(join(cwd, "Direct0.purs"), "utf8") + `
renderBench :: Effect String
renderBench = Marked.parse("**v${run}**", { async: false })
`)
  build("edit-npm")
  write(types, compatible)
  build("dts-compatible")
  write(types, declaration.replace("string", "string | undefined"))
  build("dts-breaking")
  write(types, compatible)
  build("dts-restore")
  return { run, scenarios }
}

const samples = []
for (let run = 1; run <= runs; run++) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "purs-npm-bench-")))
  console.error(`Run ${run}/${runs}${args.keep ? " in " + cwd : ""}`)
  try {
    samples.push(measure(cwd, run))
  } finally {
    if (!args.keep) rmSync(cwd, { recursive: true, force: true })
  }
}

const summary = Object.fromEntries(samples[0].scenarios.map(({ name }, i) => {
  const rows = samples.map(s => s.scenarios[i])
  const times = rows.map(s => s.wallMs).sort((a, b) => a - b)
  const median = (times[Math.floor((runs - 1) / 2)] + times[Math.floor(runs / 2)]) / 2
  const peakMiB = Math.max(...rows.map(s => s.worker.peakRssBytes)) / 1048576
  return [name, { medianMs: Math.round(median), peakMiB: +peakMiB.toFixed(1), hits: rows[0].worker.cacheHits }]
}))
const report = JSON.stringify({ format: "purs-npm-benchmark/2", environment, settings: { runs, copies, npmCache }, runs: samples, summary }, null, 2)
if (args.json) writeFileSync(args.json, report + "\n")
console.log(report)
for (const [name, s] of Object.entries(summary)) console.error(`${name}  ${s.medianMs} ms  ${s.peakMiB} MiB  ${s.hits} hits`)
