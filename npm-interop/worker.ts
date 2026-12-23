// Run by the compiler: worker.ts [--cache]. A build may reuse checks from the
// previous one. An IDE server keeps its own state in memory.
import { createInterface } from "node:readline"
import { load, save } from "./cache.ts"
import type { NpmProject } from "./project.ts"
import type { Request, Response } from "./protocol.ts"

const cached = process.argv.includes("--cache")
let project: NpmProject | undefined

async function respond(request: Request): Promise<Response> {
  const reused = cached ? load(request) : undefined
  if (reused) return reused
  const { NpmProject } = await import("./project.ts")
  project ??= new NpmProject()
  if (request.tag === "symbols") {
    const { lookup } = await import("./symbols.ts")
    return lookup(project, request.directory, request.specifier, request.prefix, request.sourceDirectory)
  }
  const { check } = await import("./checker.ts")
  const outcome = await check(project, request.directory, request.calls, request.sourceDirectory)
  if ("tag" in outcome) return outcome
  if (cached) save(request, outcome.response, outcome.inputs)
  return outcome.response
}

for await (const line of createInterface({ input: process.stdin })) {
  process.stdout.write(JSON.stringify(await respond(JSON.parse(line) as Request)) + "\n")
}
