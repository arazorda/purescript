import { execFileSync } from "node:child_process"
import { join, resolve } from "node:path"

// Only compile the versions in the example lockfile, even if Spago has
// fetched other versions in this checkout.
const cwd = join(import.meta.dirname, "spago-example")
execFileSync("spago", ["fetch", "--quiet"], { cwd })
export const dependencies = execFileSync("spago", ["sources", "--quiet"], { cwd, encoding: "utf8" })
  .trim().split(/\r?\n/).filter(path => path.startsWith(".spago/")).map(path => resolve(cwd, path))
