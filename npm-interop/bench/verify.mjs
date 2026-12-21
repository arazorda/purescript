// Runs the compiled benchmark modules and checks what they do, for
// benchmark.mjs only. It runs in a fresh Node process per build, so it always
// loads the output of that build.
//
//   node bench/verify.mjs <output directory> <expectations JSON>
//
// Prints { executed, checks } as JSON. Any wrong value or error exits
// nonzero.
import assert from "node:assert/strict"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const [output, json] = process.argv.slice(2)
const { copies, plain, fixture, bench } = JSON.parse(json)
const load = name => import(pathToFileURL(join(output, name, "index.js")).href)
let executed = 0
const checks = []

// One npm call made at runtime and checked.
async function expect(label, run, check) {
  const value = await run()
  check(value)
  executed++
  checks.push(label)
}

const html = "<h1>hi</h1>\n"
for (let copy = 0; copy < copies; copy++) {
  const example = await load(`Example${copy}`)
  await expect(`Example${copy}.makeId`, () => example.makeId(), id => assert.match(id, /^[A-Za-z0-9_-]{10}$/))

  const direct = await load(`Direct${copy}`)
  await expect(`Direct${copy}.render`, () => direct.render("# hi")(), value => assert.equal(value, html))
  await expect(`Direct${copy}.renderAsync`, () => {
    const pending = direct.renderAsync("a\nb")()
    assert.ok(pending instanceof Promise)
    return pending
  }, value => assert.equal(value, "<p>a<br>b</p>\n"))
  await expect(`Direct${copy}.renderWith false`, () => direct.renderWith(false)("# hi")(), value => assert.equal(value, html))
  await expect(`Direct${copy}.renderWith true`, () => direct.renderWith(true)("# hi")(), value => assert.equal(value, html))
  await expect(`Direct${copy}.renderDefault`, () => direct.renderDefault("# hi")(), value => assert.equal(value, html))
  if (copy === 0 && bench !== undefined) {
    await expect(`Direct${copy}.renderBench`, () => direct.renderBench(), value =>
      assert.equal(value, `<p><strong>v${bench}</strong></p>\n`))
  }

  const schema = await load(`Schema${copy}`)
  await expect(`Schema${copy}.validate`, () => schema.validate({ name: "Ana" })(), value =>
    assert.deepEqual(value, { name: "Ana" }))
  await expect(`Schema${copy}.validate rejects`, () => {
    try {
      schema.validate({ name: 3 })()
    } catch (error) {
      return error
    }
    assert.fail("Zod accepted an invalid record")
  }, error => assert.equal(error.constructor.name, "ZodError"))
  await expect(`Schema${copy}.validateBound`, () => schema.validateBound({ name: "Bo", active: true })(), value =>
    assert.deepEqual(value, { name: "Bo", active: true }))

  const callbacks = await load(`Callbacks${copy}`)
  await expect(`Callbacks${copy}.echo`, () => callbacks.echo("same")(), value => assert.equal(value, "same"))
  let decorated = 0
  await expect(`Callbacks${copy}.format`, () => callbacks.format(text => () => {
    decorated++
    return `<${text}>`
  })("x")(), value => {
    assert.equal(value, "<x>")
    assert.equal(decorated, 1)
  })

  const local = await load(`BenchFixture${copy}`)
  await expect(`BenchFixture${copy}.labelOf`, () => local.labelOf(7)(), value => assert.equal(value, `${fixture}:7`))
}

const { value } = await load("Plain")
assert.equal(value, plain)
checks.push("Plain.value")

process.stdout.write(JSON.stringify({ executed, checks }) + "\n")
