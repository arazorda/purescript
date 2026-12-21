// A measuring stand-in for the npm worker, for benchmark.mjs only. The
// compiler starts it exactly like worker.ts:
//
//   node --experimental-import-meta-resolve -- bench/worker-metrics.mjs --stdio [--cache-dir DIR]
//
// It runs the real worker in this process, so the compiler sees the same
// stdout. It observes, without changing anything:
// - each request line, through the 'line' event of the worker's readline
//   interface, and each response, through process.stdout.write;
// - resident memory: the kernel's peak (process.resourceUsage().maxRSS, in
//   KiB) and periodic samples of process.memoryUsage().rss;
// - the persistent cache: the --cache-dir the compiler passed, if any, and
//   the top-level cache field ("hit" or "miss") of each response.
// With PURS_NPM_BENCH_METRICS set to a directory, it writes start-<id>.json
// on startup and done-<id>.json on exit. Without it, it only runs the worker.
import { randomUUID } from "node:crypto"
import { renameSync, writeFileSync } from "node:fs"
import { createRequire, syncBuiltinESMExports } from "node:module"
import { basename, join } from "node:path"

const directory = process.env.PURS_NPM_BENCH_METRICS
const id = `${process.pid}-${randomUUID()}`
const started = performance.now()
const requests = []
let pending = []
let sampledPeak = process.memoryUsage().rss
const cacheFlag = process.argv.indexOf("--cache-dir")
const cacheDir = cacheFlag >= 0 ? process.argv[cacheFlag + 1] ?? null : null

function summary(text) {
  try {
    const request = JSON.parse(text)
    const calls = Array.isArray(request.calls) ? request.calls : []
    return {
      // The compiler checks a module's batch in that module's output directory.
      module: typeof request.directory === "string" ? basename(request.directory) : null,
      imports: Array.isArray(request.imports) ? request.imports.length : 0,
      calls: calls.length,
      callbacks: calls.reduce((n, call) =>
        n + (Array.isArray(call?.args) ? call.args.filter(arg => arg && typeof arg === "object" && "callback" in arg).length : 0), 0),
    }
  } catch {
    return { malformed: true }
  }
}

function outcome(text) {
  try {
    const response = JSON.parse(text)
    const cache = "cache" in response ? response.cache : undefined
    if (Array.isArray(response.errors)) return { ok: false, errors: response.errors.length, cache }
    return {
      ok: true,
      cache,
      results: Array.isArray(response.results) ? response.results.length : 0,
      callbacks: Array.isArray(response.callbacks) ? response.callbacks.length : 0,
    }
  } catch {
    return { ok: false, unparsable: true }
  }
}

if (directory) {
  writeFileSync(join(directory, `start-${id}.json`), JSON.stringify({ id, pid: process.pid }))

  // Observe requests through the worker's own readline interface. A second
  // 'line' listener receives the same lines and consumes nothing.
  const readline = createRequire(import.meta.url)("node:readline")
  const createInterface = readline.createInterface
  readline.createInterface = (...args) => {
    const lines = createInterface(...args)
    lines.on("line", line => pending.push({ at: performance.now(), bytes: Buffer.byteLength(line), ...summary(line) }))
    return lines
  }
  syncBuiltinESMExports()

  // Every response is one write of one JSON line, passed on unchanged.
  const write = process.stdout.write
  process.stdout.write = function (chunk, ...rest) {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    const request = pending.shift()
    if (request) {
      requests.push({ ...request, ms: performance.now() - request.at, responseBytes: Buffer.byteLength(text), ...outcome(text) })
    }
    return write.call(this, chunk, ...rest)
  }

  const sampler = setInterval(() => {
    sampledPeak = Math.max(sampledPeak, process.memoryUsage().rss)
  }, 20)
  sampler.unref()

  process.on("exit", code => {
    sampledPeak = Math.max(sampledPeak, process.memoryUsage().rss)
    // The benchmark may already have removed an interrupted workspace.
    try {
      const temporary = join(directory, `pending-${id}.json`)
      writeFileSync(temporary, JSON.stringify({
        id,
        code,
        uptimeMs: performance.now() - started,
        cacheDir,
        maxRssBytes: process.resourceUsage().maxRSS * 1024,
        sampledPeakRssBytes: sampledPeak,
        requests: requests.map(({ at, ...request }) => ({ ...request, atMs: at - started })),
        unanswered: pending.length,
      }))
      // The compiler may exit while we're flushing. Publish a complete sample.
      renameSync(temporary, join(directory, `done-${id}.json`))
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  })
  // The compiler stops its worker with SIGTERM. Exit as Node would, after
  // the 'exit' handler above has recorded the metrics.
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(128 + (signal === "SIGTERM" ? 15 : 2)))
}

await import(new URL("../worker.ts", import.meta.url).href)
