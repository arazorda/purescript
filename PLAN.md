# Native npm imports for PureScript

This compiler fork checks npm calls against installed TypeScript declarations and emits JavaScript adapters. A breaking package upgrade points to the affected PureScript declaration or call. Modules without npm dependencies need no worker.

Based on `purescript/purescript` at `59d99e6c`. All six experimental milestones are implemented. See the [editor guide](npm-interop/IDE.md) for completion, documentation, go-to-definition and diagnostics.

## Current status and how to run it

Try [checked imports](npm-interop/native/Example.purs), [direct calls](npm-interop/native/Direct.purs), [methods](npm-interop/native/Schema.purs) or [callbacks](npm-interop/native/Callbacks.purs). The linked examples compile without handwritten JS. For instance, `Marked.parse(input, { async: false })` returns `Effect String`, while a runtime flag or omitted options give `Effect (JSUnion String (Promise String))` with the pinned declarations.

Use Stack, Node 22.18+, npm and Spago 1.x from the repository root. If using this checkout's local toolchain, first run `export STACK_ROOT="$PWD/.build/stack" PATH="$PWD/.build/toolchain:$PATH"`.

```sh
npm --prefix npm-interop ci
npm --prefix npm-interop test
stack build --fast purescript:exe:purs
stack exec -- npm --prefix npm-interop run test:native
stack test --fast
stack exec -- npm --prefix npm-interop run example
```

The [IDE tests](npm-interop/ide.test.mjs) start the fork on temporary loopback ports and use real editor commands. The [native tests](npm-interop/native.test.mjs) fetch Effect and Prelude using Spago. They compile and execute real packages and change installed declarations between builds. To use a specific compiler, set `PURS` to its absolute path.

The [Spago example](npm-interop/spago-example/src/Token.purs) creates a nanoid and validates it with Zod. The [workspace](npm-interop/spago-example/spago.yaml) pins Effect and Prelude.

In your project, install the npm packages and compile your sources with the fork. Include the [support module](npm-interop/support/JS/Npm.purs) for promises and unions. Its two opaque types have nominal roles and preserve the JavaScript value unchanged. A module with direct calls must import `Effect` and, for results that need them, `JS.Npm`. Otherwise the call reports an unknown type. The same goes for `Foreign` of the `foreign` package (where a library says `any` or `unknown`), `Nullable` of `Data.Nullable` (for optional fields and `null`/`undefined` unions), and `Uint8Array` of `Data.ArrayBuffer.Types` (for `Uint8Array` and Node `Buffer`).

```sh
purs compile 'src/**/*.purs' '.spago/p/*/src/**/*.purs' /absolute/path/to/npm-interop/support/JS/Npm.purs --npm-worker /absolute/path/to/npm-interop/worker.ts
```

The flag names a script the compiler executes with Node. Use a trusted worker. Resolution starts in the emitted module's directory, so the output must be able to resolve the intended package. The [worker](npm-interop/worker.ts) uses TypeScript 5.9.3 with strict NodeNext ESM checking, loads `@types/node` for `node:*` built-in specifiers, and walks upward from the `.purs` source directory before falling back to the output directory to find package-local `node_modules/@types` in monorepos. Direct calls and qualified property-chain reads (such as `Sharp.default.versions.sharp` or `Crypto.constants."RSA_PKCS1_PADDING"`) return `Effect`. An explicit foreign import takes primitives, `Uint8Array`, `Foreign`, and nullables, arrays, closed records and promises of these. It returns an `Effect` of the same or of unions. `purs graph` also accepts `--npm-worker`.

The CLI stores each successful npm check next to the generated code in `<output>/<Module>/npm.json`. Delete the file to force a check. Only reuse output from a trusted build, since a writer with access to it can change the code you run.

For Spago, run `spago build --purs-args "--npm-worker=/absolute/path/to/worker.ts"`. Use the same worker and output directory for `purs ide server`.

Setting `backend` in `spago.yaml` asks the compiler for CoreFn only, which leaves out the generated adapters. Build without it, then run the backend.

## Arrays, promises and any

```purescript
import npm "@tursodatabase/serverless" as Turso

send :: String -> Array { sql :: String, args :: Array Foreign } -> Effect (Promise Foreign)
send url statements = do
  db <- Turso.connect({ url })
  db.batch(statements, "immediate")
```

- An array literal has a known length, so it can also meet a tuple. Any other array cannot, nor a type that needs at least one item.
- A library's `any` or `unknown` becomes `Foreign`. In the other direction only a `Foreign` meets `any`, because TypeScript would let everything through. Use `unsafeToForeign` to say so.
- A result that contains `any` only goes back to npm where `any` or `unknown` is expected, and a function or method that is itself `any` cannot be called.
- Arrays are copied like records, also in what a promise settles with.
- A `Promise` can be passed on, for example to `waitUntil` of `@vercel/functions`. It is the same JavaScript value as the `Promise` of `aff-promise`.

## Lazy imports

`import lazy Page.Settings as Settings` loads a PureScript module on demand, and needs no npm worker. Each value becomes an effect that returns a promise.

```purescript
import Effect (Effect)
import JS.Npm (Promise)
import lazy Page.Settings as Settings

loadRender :: Effect (Promise (Settings.Options -> String))
loadRender = Settings.render
```

The compiler checks the name and type, then [generates](src/Language/PureScript/Make/Lazy.hs) a JavaScript `import()` in `foreign.js`. A bundler that supports splitting, such as `esbuild --bundle --splitting --format=esm --outdir=dist`, moves the module into its own file.

- Types are free to use through the alias. Constructors, operators and instances load the module immediately, so the compiler reports `LazyImportNotSplit`. It cannot see other modules that import the same module normally, which also prevents a split.
- Values with a class constraint or a name that is not a JavaScript identifier are rejected. Export a concrete version instead.
- `purs-backend-es` 1.4.3 copies FFI files from the source folder and misses generated ones. Copy them after its build, which npm adapters need too:

```sh
rsync -a --include='*/' --include='foreign*.js' --exclude='*' output/ output-es/
```

## Milestones

1. **Checked imports.** `foreign import nanoid from "nanoid" :: Int -> Effect String` checks a named ESM export. [Code generation](src/Language/PureScript/Make/Actions.hs) combines delayed adapters and ordinary handwritten FFI. A JavaScript number can accept an `Int` argument but cannot guarantee an `Int` result.
2. **Direct calls.** [Lowering](src/Language/PureScript/Make/Npm.hs) introduces private bindings. PureScript first infers arguments, including literals, arrays and closed records. [TypeScript](npm-interop/checker.ts) resolves overloads in one batch without seeing the expected result. [The compiler](src/Language/PureScript/Make.hs) then checks the module with the inferred signatures. Annotate unconstrained inputs. Modules without direct calls need only one pass.
3. **Methods and opaque values.** An earlier call can supply a receiver, a bound value or a nested effect. The adapter preserves `this`, runs nested effects once in source order and copies arrays and closed records recursively. A schema has a private type tied to its call site and cannot appear in exports. Use a simple `<-` binding for methods. Optional record properties and `null`/`undefined` unions map to `Data.Nullable.Nullable`, and `Uint8Array`/`Buffer` map to `Data.ArrayBuffer.Types.Uint8Array`. Arbitrary aliases, open records, nested opaque results and unions of two promises remain unsupported.
4. **Callbacks and effects.** Pass a callback directly to an import or method. Its inputs are primitive, with `Unit` for a nullary callback. The compiler checks the body against the library's parameter types. The adapter runs a returned effect once per invocation and discards `void` results. [JS.Npm.Async](npm-interop/support/JS/Npm/Async.purs) provides `attempt` for throws and `observe` for throws, rejection, success or cancellation. Cancellation stops delivery. Use `onCancel` to abort the underlying work. A [lazy worker](src/Language/PureScript/Make/NpmSession.hs) serves one build or IDE session. It reuses parsed declarations and checks that Node and TypeScript resolve the same installed package.
5. **Editor and builds.** [IDE queries](npm-interop/IDE.md) expose package exports through `complete` and `type`. Keep npm imports last when using the import editor. An unsaved rebuild checks the buffer without updating build output. The [Spago example](npm-interop/spago-example) exercises real packages. The [benchmark](npm-interop/BENCHMARK.md) times seven builds, including a breaking dependency edit.
6. **Incremental checks.** The CLI recomputes the request and reuses only [successful batches](npm-interop/cache.ts). A hit requires matching toolchain, output location, file contents, resolution lookups, symlinks and runtime package identity. PureScript still checks dependents. [Native](npm-interop/native.test.mjs) and [project tests](npm-interop/project.test.ts) cover declaration edits with unchanged timestamps. The IDE keeps its cache in memory.

## Open questions

- Should direct calls have an explicit marker to distinguish them from ordinary application and record access?
- How should projects pin TypeScript and choose resolution settings?
- Which unions can cross the boundary safely without a user-supplied decoder?
