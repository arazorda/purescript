// Node.js remembers manifests for the life of a thread. Resolve in a new one,
// so a long IDE session sees packages as a new process would.
import { parentPort, workerData } from "node:worker_threads"

const { parent, specifiers } = workerData
parentPort.postMessage(specifiers.map(specifier => {
  try {
    return { tag: "resolved", specifier, url: import.meta.resolve(specifier, parent) }
  } catch (error) {
    return { tag: "missing", specifier, reason: error.message }
  }
}))
