// Exercise the same socket protocol an editor uses, with the fork on PATH.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { connect, createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"

const purs = process.env.PURS || "purs"
const worker = pathToFileURL(join(import.meta.dirname, "worker.ts")).href
const host = "127.0.0.1"

async function freePort() {
  const server = createServer()
  server.listen(0, host)
  await once(server, "listening")
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

function request(port, command, params) {
  return new Promise((resolve, reject) => {
    const socket = connect({ port, host })
    socket.setEncoding("utf8")
    socket.setTimeout(30000, () => socket.destroy(new Error("IDE command timed out: " + command)))
    socket.on("error", reject)
    socket.on("connect", () => socket.write(JSON.stringify({ command, params }) + "\n"))
    let response = ""
    socket.on("data", data => { response += data })
    socket.on("end", () => {
      try {
        resolve(command === "quit" ? null : JSON.parse(response))
      } catch (err) {
        reject(err)
      }
    })
  })
}

const main = `module Main where
import Effect (Effect)
import npm "fixture" as Lib

read :: Effect String
read = Lib.read("Ada")
`

const explicit = `module Main where
import Effect (Effect)
foreign import read from "fixture" :: String -> Effect String
`

async function fixture(t, enabled = true) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "purs-ide-npm-")))
  const file = path => join(cwd, path)
  const write = (path, text) => {
    mkdirSync(dirname(file(path)), { recursive: true })
    writeFileSync(file(path), text)
  }
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const install = (dir, signature) => {
    const pkg = dir + "node_modules/fixture/"
    write(pkg + "package.json", JSON.stringify({
      name: "fixture", type: "module", exports: { types: "./index.d.ts", default: "./index.js" },
    }))
    write(pkg + "index.js", "export const read = name => 'Hello ' + name")
    write(pkg + "index.d.ts", signature)
  }
  // The installed copy next to the emitted module must win for *all* commands.
  install("", "export function wrongPackage(): boolean")
  const types = "dist/Main/node_modules/fixture/index.d.ts"
  const declaration = `/** Read the label. */
export function read(name: string): string
export function refresh(): boolean
`
  install("dist/Main/", declaration)
  write("Effect.purs", "module Effect where\nforeign import data Effect :: Type -> Type\n")
  write("src/Main.purs", main)
  write("trace.mjs", `import { appendFileSync } from "node:fs"
appendFileSync("workers", process.pid + "\\n")
await import(${JSON.stringify(worker)})
`)
  execFileSync(purs, ["compile", "Effect.purs", "--output", "dist"], { cwd, stdio: "pipe" })
  const port = await freePort()
  const args = ["ide", "server", "--port", String(port), "--output-directory", "dist", "src/*.purs", "Effect.purs"]
  if (enabled) args.push("--npm-worker", file("trace.mjs"))
  const child = spawn(purs, args, { cwd, stdio: ["ignore", "pipe", "pipe"] })
  let log = ""
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { log += chunk })
  const exit = once(child, "exit")
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000)
      try {
        await request(port, "quit").catch(() => child.kill())
        await exit
      } finally {
        clearTimeout(timer)
      }
    }
  })
  const send = (command, params) => request(port, command, params)
  const ok = async (command, params) => {
    const reply = await send(command, params)
    assert.equal(reply.resultType, "success", JSON.stringify(reply.result))
    return reply.result
  }
  for (let retries = 100; ; retries--) {
    try {
      await ok("load")
      break
    } catch (error) {
      if (!retries || child.exitCode !== null || error.code !== "ECONNREFUSED") {
        throw new Error(log || "Could not connect to purs ide", { cause: error })
      }
      await delay(50)
    }
  }
  assert.equal(existsSync(file("workers")), false)
  return { file, write, ok, send, declaration, types }
}

const query = npm => ({ currentModule: "Main", npm })
const buffer = text => ({ file: "data:" + text, actualFile: "src/Main.purs" })

test("IDE completion, docs and definition share package resolution with rebuild and follow edits", async t => {
  const { file, write, ok, send, declaration, types } = await fixture(t)
  const matches = await ok("complete", query({ alias: "Lib", prefix: "re" }))
  assert.deepEqual(matches.map(m => m.identifier), ["read", "refresh"])
  assert.equal(matches[0].declarationType, "value")
  assert.deepEqual(await ok("complete", { ...query({ alias: "Lib" }), options: { maxResults: 1 } }), [matches[0]])
  assert.match(matches[0].documentation, /Read the label/)
  assert.match(matches[0].type, /name: string/)
  assert.equal(realpathSync(matches[0].definedAt.name), file(types))
  assert.equal(matches[0].definedAt.start[0], 2)
  const exact = { ...query({ alias: "Lib" }), search: "read" }
  assert.deepEqual(await ok("type", exact), [matches[0]])
  assert.deepEqual(await ok("complete", query({ specifier: "fixture", prefix: "read", limit: 1 })), [matches[0]])
  const saved = { file: "src/Main.purs" }
  await ok("rebuild", saved)
  assert.equal(existsSync(file("dist/.npm-cache")), false)
  assert.match(readFileSync(file("dist/Main/foreign.js"), "utf8"), /fixture/)
  const { read } = await import(pathToFileURL(file("dist/Main/index.js")).href)
  assert.equal(read(), "Hello Ada")
  write(types, declaration.replace("name: string", "name: number").replace("label", "number"))
  const [updated] = await ok("type", exact)
  assert.match(updated.type, /name: number/)
  assert.match(updated.documentation, /Read the number/)
  const broken = await send("rebuild", saved)
  assert.equal(broken.resultType, "error")
  assert.equal(broken.result[0].errorCode, "NpmImportError")
  assert.equal(broken.result[0].position.startLine, 6)
  write(types, declaration)
  await ok("rebuild", saved)
  assert.equal(readFileSync(file("workers"), "utf8").trim().split("\n").length, 1)
})

test("unsaved npm buffers check inferred and explicit imports without emitting files", async t => {
  const { file, ok, send } = await fixture(t)
  const cache = readFileSync(file("dist/cache-db.json"), "utf8")
  await ok("rebuild", buffer(main.replaceAll("Lib", "Other")))
  assert.equal((await ok("complete", query({ alias: "Other", prefix: "read" })))[0].identifier, "read")
  await ok("rebuild", buffer(explicit))
  for (const [source, line] of [[main.replace('"Ada"', "42"), 6], [explicit.replace("String ->", "Int ->"), 3]]) {
    const error = await send("rebuild", buffer(source))
    assert.equal(error.resultType, "error")
    assert.equal(error.result[0].errorCode, "NpmImportError")
    assert.equal(error.result[0].filename, "src/Main.purs")
    assert.equal(error.result[0].position.startLine, line)
  }
  for (const path of ["foreign.js", "index.js", "externs.cbor"]) {
    assert.equal(existsSync(file("dist/Main/" + path)), false)
  }
  assert.equal(readFileSync(file("dist/cache-db.json"), "utf8"), cache)
})

test("bad editor queries are recoverable and ordinary completions still work", async t => {
  const { send, ok } = await fixture(t)
  for (const params of [query({ alias: "Unknown" }), query({ specifier: "no-such-pkg" }),
    { currentModule: "../Main", npm: { specifier: "fixture" } }]) {
    assert.equal((await send("complete", params)).resultType, "error")
  }
  assert.deepEqual(await ok("complete", query({ alias: "Lib", prefix: "missing" })), [])
  await ok("rebuild", buffer(main))
  const local = await ok("type", { search: "read", currentModule: "Main" })
  assert.ok(local.some(m => m.module === "Main" && /Effect String/.test(m.type)), JSON.stringify(local))
})

test("IDE npm checking is opt-in and loading ordinary modules needs no worker", async t => {
  const { file, send, ok } = await fixture(t, false)
  const disabled = await send("complete", query({ alias: "Lib" }))
  assert.equal(disabled.resultType, "error")
  assert.match(disabled.result, /--npm-worker/)
  const error = await send("rebuild", buffer(main))
  assert.equal(error.resultType, "error")
  assert.match(error.result[0].message, /--npm-worker/)
  await ok("rebuild", buffer("module Main where\nfoo = 42\n"))
  assert.equal(existsSync(file("workers")), false)
})

test("an IDE rebuild cannot make a later CLI build skip npm verification", async t => {
  const { file, ok, types, write, declaration } = await fixture(t)
  await ok("rebuild", { file: "src/Main.purs" })
  write(types, declaration.replace("name: string", "name: number"))
  const run = spawnSync(purs, ["compile", "--output", "dist", "--json-errors", "--npm-worker",
    file("trace.mjs"), "Effect.purs", "src/Main.purs"], { cwd: file("."), encoding: "utf8", timeout: 30000 })
  assert.equal(run.status, 1, run.stderr)
  const { errors } = JSON.parse(run.stdout)
  assert.equal(errors[0].errorCode, "NpmImportError")
  assert.equal(errors[0].position.startLine, 6)
})
