import assert from "node:assert/strict"
import { makeToken } from "./output/Token/index.js"

const token = makeToken()
assert.match(token, /^[A-Za-z0-9_-]{10}$/)
console.log("Validated a 10-character nanoid with Zod.")
