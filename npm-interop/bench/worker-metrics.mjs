import { subscribe } from "node:diagnostics_channel"
import { appendFileSync } from "node:fs"
import { basename } from "node:path"

// Write before the compiler receives the response, including on failures.
subscribe("purs.npm.check", ({ directory, request, response, ms }) => {
  appendFileSync(process.env.PURS_NPM_BENCH_METRICS, JSON.stringify({
    pid: process.pid, module: basename(directory), ms, cache: response.cache,
    imports: request.imports?.length ?? 0, errors: response.errors?.length ?? 0,
    calls: response.results?.length ?? 0, callbacks: response.callbacks?.length ?? 0,
    rss: Math.max(process.resourceUsage().maxRSS * 1024, process.memoryUsage.rss()),
  }) + "\n")
})

await import("../worker.ts")
