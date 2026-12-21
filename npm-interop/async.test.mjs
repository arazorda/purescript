import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as nextTurn } from "node:timers/promises"
import { attempt, observe } from "./support/JS/Npm/Async.js"

function record(events) {
  const log = name => value => () => { events.push([name, value]) }
  return {
    onSuccess: log("success"),
    onThrow: log("throw"),
    onReject: log("reject"),
    onCancel: () => { events.push(["cancel"]) },
  }
}

test("a throw while starting a promise is synchronous, distinct from its rejection", async () => {
  const events = []
  const handlers = record(events)
  const reason = { problem: "failed" }
  const rejected = observe(() => Promise.reject(reason))(handlers)()
  const thrown = observe(() => { throw null })(handlers)()
  thrown()
  assert.deepEqual(events, [["throw", null]])
  await nextTurn()
  rejected()
  assert.deepEqual(events, [["throw", null], ["reject", reason]])
  assert.equal(events[1][1], reason)
})

test("cancellation runs cleanup once, even if it reenters and the promise later rejects", async () => {
  for (const settle of ["resolve", "reject"]) {
    const events = []
    const promise = Promise.withResolvers()
    const cancel = observe(() => promise.promise)({
      ...record(events),
      onCancel() {
        events.push("cancel")
        cancel()
        promise[settle](42)
      },
    })()
    cancel()
    cancel()
    await nextTurn()
    assert.deepEqual(events, ["cancel"])
  }
})

test("settlement before cancellation delivers once and releases the cancel hook", async () => {
  const events = []
  const cancel = observe(() => Promise.resolve("done"))(record(events))()
  await nextTurn()
  cancel()
  assert.deepEqual(events, [["success", "done"]])
})

test("attempt catches synchronous callback throws and leaves handler exceptions alone", () => {
  const events = []
  const handlers = record(events)
  attempt(() => 4)(handlers)()
  attempt(() => ["a"].map(() => { throw "callback" }))(handlers)()
  assert.throws(() => attempt(() => true)({
    ...handlers, onSuccess: () => () => { throw new Error("handler") },
  })(), /handler/)
  assert.deepEqual(events, [["success", 4], ["throw", "callback"]])
})
