#!/usr/bin/env node
// End-to-end benchmark for npm imports: the fork's `purs compile` with the
// real worker, the installed marked, zod and nanoid, and the demo's Prelude
// and Effect sources, in disposable workspaces under the OS temp directory.
//
//   node benchmark.mjs [--runs N] [--copies N] [--no-npm-cache] [--json FILE] [--purs PATH] [--keep]
//
// Each run builds a fresh workspace and measures, in order:
//   cold            no output directory
//   unchanged       nothing changed since the last build
//   edit-plain      a module without npm imports changed
//   edit-npm        a module with npm calls gained a new call
//   dts-compatible  a declaration file changed compatibly
//   dts-breaking    a declaration file changed incompatibly; must fail
//   dts-restore     the compatible declaration file is back
// By default purs keeps its persistent cache of successful npm checks in
// output/.npm-cache; --no-npm-cache passes the same flag to purs for an
// equivalent baseline. Every worker response is attributed to its module and
// counted as newly type-checked or served from the cache.
// Every successful build is executed in a fresh Node process, which calls
// each npm-backed export and checks its result. Any unexpected compiler
// result, runtime failure or missing worker metric fails the benchmark.
//
// The JSON report goes to stdout (and --json FILE); a summary goes to stderr.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { cpus, release, tmpdir, totalmem } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { parseArgs } from "node:util"

const root = import.meta.dirname
const wrapper = join(root, "bench", "worker-metrics.mjs")
const verifier = join(root, "bench", "verify.mjs")
const demo = join(root, "demo")
const packages = ["marked", "nanoid", "zod"]
const native = ["Example", "Direct", "Schema", "Callbacks"]
// Every module that sends the worker a batch, per copy.
const npmModules = [...native, "BenchFixture"]
const compileTimeout = 10 * 60 * 1000
const metricsTimeout = 30 * 1000

const usage = `Usage: node benchmark.mjs [options]

  --runs N      fresh workspaces to measure, each with every scenario (default 3)
  --copies N    copies of each npm-backed module per workspace (default 1)
  --no-npm-cache
                pass --no-npm-cache to purs compile, so every batch is checked
  --json FILE   also write the JSON report to FILE
  --purs PATH   compiler to run (default: $PURS, then purs on PATH)
  --keep        keep the workspaces, and print where they are
  --help        show this text
`

function options() {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "3" },
      copies: { type: "string", default: "1" },
      json: { type: "string" },
      purs: { type: "string" },
      "no-npm-cache": { type: "boolean", default: false },
      keep: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  })
  if (values.help) {
    process.stdout.write(usage)
    process.exit(0)
  }
  const count = (name, max) => {
    const value = Number(values[name])
    if (!Number.isInteger(value) || value < 1 || value > max) {
      throw new Error(`--${name} must be an integer from 1 to ${max}, not ${JSON.stringify(values[name])}`)
    }
    return value
  }
  return {
    runs: count("runs", 100),
    copies: count("copies", 50),
    json: values.json && resolve(values.json),
    purs: values.purs ?? process.env.PURS ?? "purs",
    npmCache: !values["no-npm-cache"],
    keep: values.keep,
  }
}

// Workspaces are removed on every exit path, including signals, which also
// stop the compiler or verifier that is running.
const workspaces = new Set()
const children = new Set()
let keep = false
function cleanup() {
  for (const child of children) child.kill("SIGTERM")
  if (keep) return
  for (const directory of workspaces) rmSync(directory, { recursive: true, force: true })
  workspaces.clear()
}
process.on("exit", cleanup)
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  process.on(signal, () => {
    process.stderr.write(`benchmark stopped by ${signal}\n`)
    cleanup()
    process.exit(code)
  })
}

// The node that purs starts for the worker comes first on PATH, so the
// worker runs on the same Node as this benchmark.
const env = { ...process.env, PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) }

function run(command, args, cwd, extra = {}) {
  const child = spawnSync(command, args, { cwd, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...extra })
  if (child.error) throw new Error(`Could not run ${command}: ${child.error.message}`)
  return child
}

// The measured processes run asynchronously, so a signal can stop them.
function runAsync(command, args, cwd, { timeout, env: childEnv = env }) {
  return new Promise((done, failed) => {
    const child = spawn(command, args, { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"] })
    children.add(child)
    const stdout = []
    const stderr = []
    child.stdout.on("data", chunk => stdout.push(chunk))
    child.stderr.on("data", chunk => stderr.push(chunk))
    const timer = setTimeout(() => child.kill("SIGTERM"), timeout)
    child.on("error", error => {
      clearTimeout(timer)
      children.delete(child)
      failed(new Error(`Could not run ${command}: ${error.message}`))
    })
    child.on("close", (status, signal) => {
      clearTimeout(timer)
      children.delete(child)
      done({ status, signal, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") })
    })
  })
}

function environment(purs) {
  const version = (command, args) => {
    try {
      return execFileSync(command, args, { env, encoding: "utf8" }).trim()
    } catch {
      return null
    }
  }
  const help = run(purs, ["compile", "--help"], root)
  const text = `${help.stdout}${help.stderr}`
  for (const flag of ["--npm-worker", "--no-npm-cache"]) {
    if (!text.includes(flag)) {
      throw new Error(`${purs} has no ${flag} option. Set PURS or --purs to a current npm-interop build of purs.`)
    }
  }
  const pursPath = purs.includes("/") ? resolve(purs) : version("which", [purs])
  const cpu = cpus()
  return {
    node: process.version,
    nodeOnPathForWorker: version("node", ["--version"]),
    typescript: JSON.parse(readFileSync(join(root, "node_modules", "typescript", "package.json"), "utf8")).version,
    packages: Object.fromEntries(packages.map(name =>
      [name, JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version])),
    purs: version(purs, ["--version"]),
    pursPath,
    spago: version("spago", ["--version"]),
    platform: process.platform,
    arch: process.arch,
    osRelease: release(),
    cpuModel: cpu[0]?.model ?? null,
    cpuCount: cpu.length,
    totalMemoryBytes: totalmem(),
  }
}

// The Prelude and Effect sources the demo resolves, fetched once if needed.
function dependencySources() {
  const sources = () => {
    const child = run("spago", ["sources", "--quiet"], demo)
    if (child.status !== 0) throw new Error(`spago sources failed:\n${child.stderr}`)
    return child.stdout.trim().split(/\r?\n/).filter(path => path.startsWith(".spago/")).map(path => resolve(demo, path))
  }
  let globs = sources()
  if (!globs.length || globs.some(glob => !existsSync(glob.slice(0, glob.indexOf("*")) || glob))) {
    const fetched = run("spago", ["fetch", "--quiet"], demo)
    if (fetched.status !== 0) throw new Error(`spago fetch failed:\n${fetched.stderr}`)
    globs = sources()
  }
  if (!globs.length) throw new Error("spago listed no dependency sources for the demo")
  return globs
}

// A local package whose declarations the benchmark edits between builds.
const fixtureJs = "export function label(id) { return `id:${id}` }\n"
const declarations = {
  base: "export declare function label(id: number): string\n",
  compatible: "// A compatible upgrade: one more export.\nexport declare function label(id: number): string\nexport declare function extra(): number\n",
  breaking: "export declare function label(id: number): string | undefined\n",
}

const plainModule = value => `module Plain where\n\nvalue :: Int\nvalue = ${value}\n`
const fixtureModule = copy => `module BenchFixture${copy} (labelOf) where

import Effect (Effect)
import npm "bench-fixture" as Fixture

labelOf :: Int -> Effect String
labelOf n = Fixture.label(n)
`
const benchCall = value => `
renderBench :: Effect String
renderBench = Marked.parse("**v${value}**", { async: false })
`

// Rename the module in a copy of a native fixture: "module Direct" becomes
// "module Direct0".
function renamed(source, name, copy) {
  const header = new RegExp(`^module ${name}\\b`, "m")
  assert.match(source, header, `native/${name}.purs no longer declares module ${name}`)
  return source.replace(header, `module ${name}${copy}`)
}

function workspace(copies) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "purs-npm-bench-")))
  workspaces.add(directory)
  const write = (path, text) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true })
    writeFileSync(join(directory, path), text)
  }
  // Installed packages are linked, so this workspace resolves the same files
  // as the tests; only the fixture is a real directory the benchmark edits.
  mkdirSync(join(directory, "node_modules"))
  for (const name of packages) {
    symlinkSync(join(root, "node_modules", name), join(directory, "node_modules", name), "dir")
  }
  write("node_modules/bench-fixture/package.json", JSON.stringify({
    name: "bench-fixture", type: "module", exports: { ".": { types: "./index.d.ts", default: "./index.js" } },
  }))
  write("node_modules/bench-fixture/index.js", fixtureJs)
  write("node_modules/bench-fixture/index.d.ts", declarations.base)
  for (let copy = 0; copy < copies; copy++) {
    for (const name of native) {
      write(`src/${name}${copy}.purs`, renamed(readFileSync(join(root, "native", `${name}.purs`), "utf8"), name, copy))
    }
    write(`src/BenchFixture${copy}.purs`, fixtureModule(copy))
  }
  write("src/Plain.purs", plainModule(0))
  mkdirSync(join(directory, ".metrics"))
  return { directory, write, metrics: join(directory, ".metrics") }
}

// Wait until every worker that started has written its metrics: the
// compiler stops its worker when the build ends but does not wait for it.
async function workerMetrics(directory) {
  const deadline = Date.now() + metricsTimeout
  for (;;) {
    const files = readdirSync(directory)
    const started = files.filter(f => f.startsWith("start-")).map(f => f.slice(6))
    const done = new Set(files.filter(f => f.startsWith("done-")).map(f => f.slice(5)))
    if (started.every(f => done.has(f))) {
      const workers = started.map(f => JSON.parse(readFileSync(join(directory, `done-${f}`), "utf8")))
      for (const f of files) rmSync(join(directory, f))
      return workers
    }
    if (Date.now() > deadline) throw new Error("A worker did not report its metrics; it may still be running")
    await sleep(25)
  }
}

// Each npm module of the workspace must get exactly one response per build.
// With the cache, every response must report "hit" or "miss"; without it,
// none may. Newly type-checked work is counted apart from cached results:
// callsChecked keeps its milestone 5 meaning, all call results in successful
// responses, and equals callsTypechecked + callsFromCache.
function summarizeWorkers(workers, { copies, npmCache, cacheDir }) {
  const requests = workers.flatMap(w => w.requests)
  if (workers.some(w => !w.requests.length) || requests.some(r => r.malformed || r.unparsable)) {
    throw new Error("Incomplete worker request or response metrics")
  }
  const expected = Array.from({ length: copies }, (_, copy) => npmModules.map(name => `${name}${copy}`)).flat().sort()
  const answered = requests.map(r => r.module).sort()
  if (JSON.stringify(answered) !== JSON.stringify(expected)) {
    throw new Error(`Expected one worker response for each of ${expected.join(", ")}; got ${answered.join(", ") || "none"}`)
  }
  for (const worker of workers) {
    if (npmCache ? worker.cacheDir !== cacheDir : worker.cacheDir !== null) {
      throw new Error(`The worker was started with --cache-dir ${worker.cacheDir ?? "(none)"}, expected ${npmCache ? cacheDir : "none"}`)
    }
  }
  for (const r of requests) {
    const valid = npmCache ? r.cache === "miss" || (r.ok && r.cache === "hit") : r.cache === undefined
    if (!valid) {
      throw new Error(`${r.module}: unexpected cache field ${JSON.stringify(r.cache)} in a ${r.ok ? "successful" : "contract error"} response`)
    }
  }
  const ok = requests.filter(r => r.ok)
  const checked = ok.filter(r => r.cache !== "hit")
  const cached = ok.filter(r => r.cache === "hit")
  const sum = (list, key) => list.reduce((n, r) => n + (r[key] ?? 0), 0)
  const status = r => r.ok ? (r.cache ?? "checked") : "error"
  return {
    processes: workers.length,
    requests: requests.length,
    successfulResponses: ok.length,
    errorResponses: requests.length - ok.length,
    unanswered: sum(workers, "unanswered"),
    importsChecked: sum(ok, "imports"),
    callsChecked: sum(ok, "results"),
    callbacksChecked: sum(ok, "callbacks"),
    contractErrors: sum(requests, "errors"),
    cacheHits: requests.filter(r => r.cache === "hit").length,
    cacheMisses: requests.filter(r => r.cache === "miss").length,
    importsTypechecked: sum(checked, "imports"),
    importsFromCache: sum(cached, "imports"),
    callsTypechecked: sum(checked, "results"),
    callsFromCache: sum(cached, "results"),
    callbacksTypechecked: sum(checked, "callbacks"),
    callbacksFromCache: sum(cached, "callbacks"),
    modules: Object.fromEntries(requests.map(r => [r.module, status(r)]).sort(([a], [b]) => a.localeCompare(b))),
    peakRssBytes: workers.length ? Math.max(...workers.map(w => Math.max(w.maxRssBytes, w.sampledPeakRssBytes))) : null,
    kernelMaxRssBytes: workers.length ? Math.max(...workers.map(w => w.maxRssBytes)) : null,
    sampledPeakRssBytes: workers.length ? Math.max(...workers.map(w => w.sampledPeakRssBytes)) : null,
    responseMsTotal: sum(requests, "ms"),
    responseMsMax: requests.length ? Math.max(...requests.map(r => r.ms)) : null,
    firstResponseMs: requests.length ? Math.min(...requests.map(r => r.atMs + r.ms)) : null,
    workerUptimeMs: sum(workers, "uptimeMs"),
  }
}

async function compile(ws, deps, purs, { copies, npmCache }) {
  const args = [
    "compile", "--json-errors", "--npm-worker", wrapper, ...(npmCache ? [] : ["--no-npm-cache"]),
    "src/**/*.purs", join(root, "support", "**", "*.purs"), ...deps,
  ]
  const started = performance.now()
  const child = await runAsync(purs, args, ws.directory, {
    timeout: compileTimeout,
    env: { ...env, PURS_NPM_BENCH_METRICS: ws.metrics },
  })
  const wallMs = performance.now() - started
  if (child.signal) throw new Error(`purs compile was stopped by ${child.signal}\n${child.stderr}`)
  let report
  try {
    report = JSON.parse(child.stdout)
  } catch {
    throw new Error(`purs compile did not print a JSON report (exit ${child.status}):\n${child.stderr}`)
  }
  if (child.status !== (report.errors.length ? 1 : 0)) {
    throw new Error(`purs compile exited ${child.status} with ${report.errors.length} errors:\n${child.stderr}`)
  }
  const cacheDir = join(ws.directory, "output", ".npm-cache")
  const worker = summarizeWorkers(await workerMetrics(ws.metrics), { copies, npmCache, cacheDir })
  const cacheFiles = existsSync(cacheDir) ? readdirSync(cacheDir).filter(f => f.endsWith(".json")).length : 0
  if (!npmCache && cacheFiles) throw new Error(`--no-npm-cache build left ${cacheFiles} files in ${cacheDir}`)
  return { wallMs, status: child.status, errors: report.errors, warnings: report.warnings.length, worker, cacheFiles }
}

async function verify(ws, expected) {
  const child = await runAsync(process.execPath, [verifier, join(ws.directory, "output"), JSON.stringify(expected)],
    ws.directory, { timeout: compileTimeout })
  if (child.status !== 0) throw new Error(`Runtime verification failed:\n${child.stderr}${child.stdout}`)
  return JSON.parse(child.stdout)
}

const describeErrors = errors => errors.map(e => `${e.filename ?? "?"}:${e.position?.startLine ?? "?"} ${e.errorCode}: ${e.message}`).join("\n")

// Check the actual work as well as the result. Restoring the last successful
// declaration can reuse it because failed checks never replace it.
function cacheSafety(name, worker, npmCache) {
  for (const [module, status] of Object.entries(worker.modules)) {
    const fixture = module.startsWith("BenchFixture")
    const changed = name === "cold" || (name === "edit-npm" && module === "Direct0")
      || (name === "dts-compatible" && fixture)
    const expected = name === "dts-breaking" && fixture ? "error"
      : !npmCache ? "checked" : changed ? "miss" : "hit"
    if (status !== expected) throw new Error(`${name}: expected ${module} to report ${expected}, got ${status}`)
  }
}

async function measure(ws, deps, purs, copies, npmCache, runIndex) {
  const expected = { copies, plain: 0, fixture: "id" }
  const scenarios = []
  const step = async (name, change, { fails = false } = {}) => {
    change?.()
    const build = await compile(ws, deps, purs, { copies, npmCache })
    cacheSafety(name, build.worker, npmCache)
    if (name === "cold" && (!build.worker.callsChecked || !build.worker.importsChecked || !build.worker.callbacksChecked)) {
      throw new Error("Cold build did not record the expected imports, direct calls and callbacks")
    }
    let runtime = null
    if (fails) {
      if (!build.errors.length) throw new Error(`${name}: the build succeeded but must fail`)
      const elsewhere = build.errors.filter(e => !/BenchFixture\d+\.purs$/.test(e.filename ?? ""))
      if (elsewhere.length) throw new Error(`${name}: unexpected errors outside the fixture modules:\n${describeErrors(elsewhere)}`)
      if (!build.errors.every(e => e.errorCode === "NpmImportError" && /undefined/.test(e.message))) {
        throw new Error(`${name}: expected npm errors about undefined:\n${describeErrors(build.errors)}`)
      }
      if (build.errors.length !== copies) throw new Error(`${name}: expected ${copies} errors, got ${build.errors.length}`)
    } else {
      if (build.errors.length) throw new Error(`${name}: the build failed:\n${describeErrors(build.errors)}`)
      if (build.worker.errorResponses) throw new Error(`${name}: the worker reported contract errors in a successful build`)
      runtime = await verify(ws, expected)
    }
    if (build.worker.unanswered) throw new Error(`${name}: the worker left ${build.worker.unanswered} requests unanswered`)
    const { errors, ...rest } = build
    scenarios.push({ name, ...rest, errors: errors.length, runtimeCallsVerified: runtime?.executed ?? null })
  }
  await step("cold")
  await step("unchanged")
  await step("edit-plain", () => {
    expected.plain = runIndex + 1
    ws.write("src/Plain.purs", plainModule(expected.plain))
  })
  await step("edit-npm", () => {
    expected.bench = runIndex + 1
    ws.write("src/Direct0.purs", readFileSync(join(ws.directory, "src", "Direct0.purs"), "utf8") + benchCall(expected.bench))
  })
  await step("dts-compatible", () => ws.write("node_modules/bench-fixture/index.d.ts", declarations.compatible))
  await step("dts-breaking", () => ws.write("node_modules/bench-fixture/index.d.ts", declarations.breaking), { fails: true })
  await step("dts-restore", () => ws.write("node_modules/bench-fixture/index.d.ts", declarations.compatible))
  return scenarios
}

function stats(values) {
  const list = values.filter(v => typeof v === "number").sort((a, b) => a - b)
  if (!list.length) return null
  const middle = Math.floor(list.length / 2)
  return {
    n: list.length,
    min: list[0],
    median: list.length % 2 ? list[middle] : (list[middle - 1] + list[middle]) / 2,
    mean: list.reduce((a, b) => a + b, 0) / list.length,
    max: list[list.length - 1],
  }
}

function summarize(runs) {
  const names = runs[0].scenarios.map(s => s.name)
  return Object.fromEntries(names.map(name => {
    const samples = runs.map(r => r.scenarios.find(s => s.name === name))
    const pick = key => samples.map(s => s.worker[key])
    return [name, {
      wallMs: stats(samples.map(s => s.wallMs)),
      workerPeakRssBytes: stats(pick("peakRssBytes")),
      workerProcesses: stats(pick("processes")),
      workerRequests: stats(pick("requests")),
      workerResponseMsTotal: stats(pick("responseMsTotal")),
      workerFirstResponseMs: stats(pick("firstResponseMs")),
      importsChecked: stats(pick("importsChecked")),
      callsChecked: stats(pick("callsChecked")),
      callbacksChecked: stats(pick("callbacksChecked")),
      cacheHits: stats(pick("cacheHits")),
      cacheMisses: stats(pick("cacheMisses")),
      importsTypechecked: stats(pick("importsTypechecked")),
      callsTypechecked: stats(pick("callsTypechecked")),
      callsFromCache: stats(pick("callsFromCache")),
      callbacksTypechecked: stats(pick("callbacksTypechecked")),
      runtimeCallsVerified: stats(samples.map(s => s.runtimeCallsVerified)),
    }]
  }))
}

function table(summary) {
  const ms = v => v == null ? "-" : `${v.toFixed(0)}`
  const mib = v => v == null ? "-" : `${(v / 1048576).toFixed(1)}`
  const median = v => String(v?.median ?? "-")
  const rows = [["scenario", "wall ms (median)", "min", "max", "worker MiB (max)", "requests", "hits", "misses",
    "calls", "typechecked", "cached", "runtime calls"]]
  for (const [name, s] of Object.entries(summary)) {
    rows.push([
      name, ms(s.wallMs.median), ms(s.wallMs.min), ms(s.wallMs.max), mib(s.workerPeakRssBytes?.max),
      median(s.workerRequests), median(s.cacheHits), median(s.cacheMisses),
      median(s.callsChecked), median(s.callsTypechecked), median(s.callsFromCache), median(s.runtimeCallsVerified),
    ])
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)))
  return rows.map(r => r.map((cell, i) => i ? cell.padStart(widths[i]) : cell.padEnd(widths[i])).join("  ")).join("\n")
}

async function main() {
  const settings = options()
  keep = settings.keep
  const machine = environment(settings.purs)
  const deps = dependencySources()
  const report = {
    format: "purs-npm-benchmark/1",
    startedAt: new Date().toISOString(),
    environment: machine,
    settings: { runs: settings.runs, copies: settings.copies, npmCache: settings.npmCache },
    scope: [
      "wallMs: one `purs compile --npm-worker` process, from spawn to exit, including the worker it starts. Workspace setup and runtime verification are not included.",
      "cold: a fresh workspace with no output directory. Operating system file caches and compiled Node code caches are not cleared.",
      "worker: measured inside the worker process by bench/worker-metrics.mjs, which runs the unchanged worker.ts. peakRssBytes is the larger of the kernel's peak RSS and 20 ms samples. The compiler's own memory is not measured.",
      "callsChecked: npm call results in successful worker responses, whether type-checked or served from the cache; importsChecked and callbacksChecked likewise. Both are unchanged from milestone 5.",
      "cacheHits, cacheMisses: worker responses whose top-level cache field is \"hit\" or \"miss\". The compiler enables the cache by default (worker --cache-dir <output>/.npm-cache); --no-npm-cache disables it, and then no response has a cache field and every successful response counts as type-checked.",
      "callsTypechecked, importsTypechecked, callbacksTypechecked: the same counts for successful responses that were not cache hits; callsFromCache and the like: those served from the cache. Contract-error responses are in errorResponses and contractErrors.",
      "modules: per build, each npm module's response: hit, miss, checked (no cache) or error. Each module must answer once and report the expected status for the scenario.",
      "cacheFiles: JSON files in output/.npm-cache after the build.",
      "runtimeCallsVerified: npm-backed exports called and checked in a fresh Node process after each successful build.",
      "modules per copy: Example (nanoid foreign import), Direct (marked direct calls), Schema (zod objects), Callbacks (zod callbacks), BenchFixture (local package whose declarations change); plus one Plain module without npm imports.",
    ],
    runs: [],
  }
  for (let i = 0; i < settings.runs; i++) {
    const ws = workspace(settings.copies)
    process.stderr.write(`run ${i + 1}/${settings.runs}${settings.npmCache ? "" : " without the npm cache"}${settings.keep ? ` in ${ws.directory}` : ""}\n`)
    report.runs.push({ run: i + 1, scenarios: await measure(ws, deps, settings.purs, settings.copies, settings.npmCache, i) })
    if (!settings.keep) {
      rmSync(ws.directory, { recursive: true, force: true })
      workspaces.delete(ws.directory)
    }
  }
  report.finishedAt = new Date().toISOString()
  report.summary = summarize(report.runs)
  const json = JSON.stringify(report, null, 2) + "\n"
  if (settings.json) writeFileSync(settings.json, json)
  process.stdout.write(json)
  process.stderr.write(`\n${table(report.summary)}\n`)
}

try {
  await main()
} catch (error) {
  process.stderr.write(`benchmark failed: ${error instanceof Error ? error.message : error}\n`)
  process.exitCode = 1
} finally {
  cleanup()
}
