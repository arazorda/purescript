// Run in a fresh process after each build so Node loads the new output.
import assert from "node:assert/strict"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const [output, json] = process.argv.slice(2)
const { copies, plain, fixture, bench } = JSON.parse(json)
const load = name => import(pathToFileURL(join(output, name, "index.js")).href)
const html = "<h1>hi</h1>\n"
for (let i = 0; i < copies; i++) {
  const example = await load(`Example${i}`)
  assert.match(example.makeId(), /^[A-Za-z0-9_-]{10}$/)

  const direct = await load(`Direct${i}`)
  assert.equal(direct.render("# hi")(), html)
  const pending = direct.renderAsync("a\nb")()
  assert.ok(pending instanceof Promise)
  assert.equal(await pending, "<p>a<br>b</p>\n")
  assert.equal(direct.renderWith(false)("# hi")(), html)
  assert.equal(await direct.renderWith(true)("# hi")(), html)
  assert.equal(await direct.renderDefault("# hi")(), html)
  if (!i && bench !== undefined) assert.equal(direct.renderBench(), `<p><strong>v${bench}</strong></p>\n`)

  const schema = await load(`Schema${i}`)
  assert.deepEqual(schema.validate({ name: "Ana" })(), { name: "Ana" })
  assert.throws(schema.validate({ name: 3 }), { name: "ZodError" })
  const person = { name: "Bo", active: true }
  assert.deepEqual(schema.validateBound(person)(), person)

  const callbacks = await load(`Callbacks${i}`)
  assert.equal(callbacks.echo("same")(), "same")
  let decorated = 0
  assert.equal(callbacks.format(text => () => {
    decorated++
    return `<${text}>`
  })("x")(), "<x>")
  assert.equal(decorated, 1)

  const local = await load(`BenchFixture${i}`)
  assert.equal(local.labelOf(7)(), `${fixture}:7`)
}
assert.equal((await load("Plain")).value, plain)
