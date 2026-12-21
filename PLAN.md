# Native npm imports for PureScript

We want to call typed npm packages from PureScript without maintaining a companion JavaScript file. A dependency upgrade that breaks a call should produce a diagnostic at the PureScript declaration or call site. Existing PureScript modules should build exactly as they do today, with no Node process required for the new checker.

This is an experimental compiler branch based on `purescript/purescript` at `59d99e6c`. The first milestone adds opt-in support for the following module.

```purescript
module Example (makeId) where

import Effect (Effect)

foreign import nanoid from "nanoid" :: Int -> Effect String

makeId :: Effect String
makeId = nanoid 10
```

## Current status and how to run it

**Milestones 1 through 6 pass locally.** The latest run passed 1,348 Haskell examples, 89 TypeScript and runtime tests, and 44 native integration tests including five live IDE tests. See the [editor guide](npm-interop/IDE.md) for completion, documentation, go-to-definition and diagnostics.

The compiler supports [checked imports](npm-interop/native/Example.purs), [direct calls](npm-interop/native/Direct.purs), [methods on opaque results](npm-interop/native/Schema.purs) and [callbacks](npm-interop/native/Callbacks.purs). A direct call asks TypeScript to infer its result from the arguments. It needs no companion JS file or PureScript foreign signature.

```purescript
module Direct where

import Effect (Effect)
import JS.Npm (JSUnion, Promise)
import npm "marked" as Marked

render :: String -> Effect String
render input = Marked.parse(input, { async: false })

renderAsync :: String -> Effect (Promise String)
renderAsync input = Marked.parse(input, { async: true })

renderWith :: Boolean -> String -> Effect (JSUnion String (Promise String))
renderWith flag input = Marked.parse(input, { async: flag })
```

The result depends on the installed package declarations. With the pinned `marked` version, omitting the options also gives the union. A runtime flag can take either value, so declaring `renderWith` to return just `Effect String` is a type error.

You can now bind the result of an npm call in a `do` block and use its TypeScript methods without writing a PureScript declaration for the object. This example uses the pinned Zod 4 package.

```purescript
module Schema (validate) where

import Prelude (bind)
import Effect (Effect)
import npm "zod" as Zod

validate :: { name :: String } -> Effect { name :: String }
validate input = do
  schema <- Zod.object({ name: Zod.string() })
  schema.parse(input)
```

Here `schema` retains its exact Zod type in the checker. PureScript sees a private type for that value and a normal record for the result of `parse`. No support module is needed for this example. A mismatched result annotation fails during compilation. Zod still checks the input at runtime and can throw a `ZodError` when the effect runs.

### Build and test

Use Stack, Node 22.18+ with native TypeScript support, npm and Spago 1.x. Run these commands from the repository root. The first Stack build downloads GHC and builds the compiler dependencies. This checkout already has a local installation of Stack 3.11.1 and GHC 9.8.4 under the ignored `.build` directory. To reuse it, run the following in your shell.

```sh
export STACK_ROOT="$PWD/.build/stack"
export PATH="$PWD/.build/toolchain:$PATH"
```

On a fresh checkout, use Stack on your PATH instead. The build and test commands are the same.

```sh
npm --prefix npm-interop ci
npm --prefix npm-interop test
stack build --fast purescript:exe:purs
stack exec -- npm --prefix npm-interop run test:native
stack test --fast
```

The [IDE tests](npm-interop/ide.test.mjs) start the fork on temporary loopback ports and use real editor commands. The [native tests](npm-interop/native.test.mjs) fetch Effect and Prelude using Spago. They compile and execute real packages and change installed declarations between builds. To use a specific compiler, set `PURS` to its absolute path.

To run the direct call and Zod examples with this checkout, first run the native tests so the demo dependencies are available. Then run these commands from the repository root.

```sh
cd npm-interop
stack exec -- purs compile native/Direct.purs native/Schema.purs native/Callbacks.purs support/JS/Npm.purs 'demo/.spago/p/*/src/**/*.purs' --npm-worker "$PWD/worker.ts"
node --input-type=module -e 'import { render } from "./output/Direct/index.js"; console.log(render("# Hello")())'
node --input-type=module -e 'import { validate } from "./output/Schema/index.js"; console.log(validate({ name: "Ada" })())'
node --input-type=module -e 'import { echo } from "./output/Callbacks/index.js"; console.log(echo("Ada")())'
cd ..
```

In your project, install the npm packages and compile your sources with the fork. Include the [support module](npm-interop/support/JS/Npm.purs) for promises and unions. Its two opaque types have nominal roles and preserve the JavaScript value unchanged. If you leave a result unannotated, bring the relevant modules into the dependency graph with `import Effect (Effect)` and, when needed, `import JS.Npm (JSUnion, Promise)`.

```sh
purs compile 'src/**/*.purs' '.spago/p/*/src/**/*.purs' /absolute/path/to/npm-interop/support/JS/Npm.purs --npm-worker /absolute/path/to/npm-interop/worker.ts
```

The flag names a script the compiler executes with Node. Use a trusted worker. Resolution starts in the emitted module's directory, so the output must be able to resolve the intended package. The [worker](npm-interop/worker.ts) uses TypeScript 5.9.3 with strict NodeNext checking. Explicit foreign imports still require primitive inputs and an `Effect` returning `String`, `Number` or `Boolean`.

The CLI stores successful npm checks in `<output>/.npm-cache/` by default. Add `--no-npm-cache` to skip both reads and writes for one build. Delete that directory to clear it, including entries for modules you removed. Treat it like the rest of the generated code and only reuse output from a trusted build. The checksum detects accidental damage. A writer with access to your build output can change the code you run.

To build and run the [Spago example](npm-interop/spago-example/src/Token.purs) from the repository root, use the fork on PATH or run the command below. It creates an ID with nanoid, validates it with Zod and checks the returned string.

```sh
stack exec -- npm --prefix npm-interop run example
```

For your own Spago project, pass the complete option as a single argument. With Spago 1.0.4 the command is `spago build --purs-args "--npm-worker=/absolute/path/to/worker.ts"`. Use the same script and output directory for `purs ide server`. The [Spago workspace](npm-interop/spago-example/spago.yaml) selects the PureScript package set. The [npm project](npm-interop/package.json) supplies the JS packages and passes the flag through its example script.

The older [stock compiler demo](npm-interop/demo.ts) still works with `npm --prefix npm-interop run demo`. It supplies the signature by hand and writes an ignored adapter next to its source. The native example is separate so this file cannot hide missing compiler output.

## First milestone — checked imports

1. [x] **Check the contract.** Give a TypeScript checker a normalized import, its argument types and its expected return type. Resolve an ESM named export in the consuming project's package context. Verify an actual call using strict TypeScript. Cover a valid import, wrong argument, wrong result, missing export and untyped declarations. Reject unsupported types with an explanation.
2. [x] **Compile and run the example with the existing FFI.** Exercise the same contract with stock `purs`, an adapter and the real npm package. The call must happen inside the `Effect` thunk. This isolates type and calling-convention mistakes before changing the language.
3. [x] **Teach the compiler the syntax.** Add contextual parsing to [Parser.y](src/Language/PureScript/CST/Parser.y), carry the package specifier and source span through the CST and [conversion](src/Language/PureScript/CST/Convert.hs), and keep `from` usable as an ordinary identifier. Add parser and diagnostic fixtures.
4. [x] **Connect the checker.** Collect named imports from the checked module and resolved environment in [Make.hs](src/Language/PureScript/Make.hs), after [type checking](src/Language/PureScript/TypeChecker.hs) and before CoreFn. This includes private imports. Externs only cover exports and CoreFn drops foreign signatures. Gate builds with `--npm-worker PATH`. Pass a batch to a Node worker and map each diagnostic to its original declaration. Leave ordinary `foreign import` unchanged.
5. [x] **Generate the adapter.** Start with the existing [FFI output path](src/Language/PureScript/Make/Actions.hs). Emit a named ESM import and a curried wrapper that delays invocation until the effect runs. Keep generated exports separate from handwritten FFI. Decide how to represent imports in CoreFn before supporting alternative backends.
6. [x] **Prove upgrades work.** Compile twice without editing the PureScript source. Change a fixture package's return type and require a failure on the second build. Initially recheck npm-dependent modules on every build. Optimize caching only after this test passes.

**Exit criteria** — A clean checkout can compile and run the example without user-authored JS. The wrong argument, wrong result and missing package cases point to the right source span. Changing only the npm dependency invalidates the check. A non-npm project needs no additional tooling. The [parser tests](tests/TestCst.hs), [failing fixture](tests/purs/failing/NpmImportEmptySpecifier.purs), [native example](npm-interop/native/Example.purs) and upstream suite pass.

## Second milestone — infer direct calls

1. [x] Parse npm namespaces separately from PureScript imports. Interpret `Alias.fn(x)` as an npm call only for an npm alias. Keep zero and multiple arguments together. Inside a larger application such as `f Id.nanoid(7)`, group the npm call before applying `f`.
2. [x] [Lower each call](src/Language/PureScript/Make/NpmCalls.hs) to a private binding with a fresh type variable for each argument and an independent result. Run PureScript inference once to capture the typed arguments. The temporary signatures stay inside the compiler.
3. [x] [Send a batch](src/Language/PureScript/Make/Npm.hs) containing these arguments and any explicit npm imports. Preserve literal values and closed record fields. The [TypeScript checker](npm-interop/checker.ts) resolves the calls and emits the same adapters it checked. It receives no expected return type for direct calls.
4. [x] [Check the module again](src/Language/PureScript/Make.hs) using concrete signatures that wrap each inferred result in `Effect`. Emit only the final types. Modules without direct calls use the usual single type check. Modules without npm usage never start the worker.
5. [x] Test the overloads above, omitted options, excess fields, wrong arity, missing input types, inferred exports across modules, mixed FFI and declaration upgrades.

**Limits.** Inputs include primitives and closed records. Adapters rebuild records from known fields, so excess-property checking also applies to record variables. The [support module](npm-interop/support/JS/Npm.purs) supplies opaque promise and union types. Milestone 4 adds a promise observer. Unions still require an explicit decoder. Annotate unconstrained PureScript inputs, for example `(input :: String)`. The compiler rechecks npm-dependent modules on every build to pick up declaration changes. The IDE import editor manages ordinary imports up to the first npm import. Keep npm imports last if you use that editor.

## Third milestone — keep complex types in TypeScript

1. [x] **Link locally bound calls.** In a `do` block, bind the result to a simple variable. [Compiler lowering](src/Language/PureScript/Make/NpmCalls.hs) checks the receiver's resolved binding position. An unrelated record field called `schema.parse` keeps its ordinary PureScript meaning, even in the same module.
2. [x] **Distinguish nested effects from bound values.** The [compiler](src/Language/PureScript/Make/Npm.hs) sends one ordered batch. A `ref` points to an already evaluated result, and an `invoke` points to an effect nested inside another call. A method carries its receiver as a separate reference. Each index can only refer to an earlier call in this batch. These indexes have no persistent meaning.
3. [x] **Keep generic types in the checker.** The [worker](npm-interop/checker.ts) refers to the inferred return types of previous adapters in one virtual TypeScript module. It calls methods on their receiver to preserve `this`. Neither the compiler nor the checker runs the npm package to infer types.
4. [x] **Protect the boundary.** Class instances and schemas retain their JavaScript identity. Each opaque call site gets a distinct private PureScript type. The transitive export check rejects an opaque type in an exported signature, including inside a record or an effect. No internal TypeScript type IDs enter externs. A closed record with supported fields can cross module boundaries. Adapters copy its known fields recursively, including when passing it back to JavaScript.
5. [x] **Exercise real packages.** The [native tests](npm-interop/native.test.mjs) cover Zod, a stateful class, wrong methods and arguments, nested effect ordering, record mutation, type inference across modules and rejected opaque exports. Each effect runs only when its enclosing action runs. Nested effects run in source order.

**Current scope.** The compiler follows a direct call, an inline record field or a simple variable bound from a call by `<-`. It does not infer arbitrary reference flow through aliases, higher-order functions or module boundaries. Write `schema <- Zod.object(...)` followed by `schema.parse(input)`. Methods use a named receiver. Opaque identities are specific to their originating call site. Optional, open, nullish and untyped fields cannot be exposed as ordinary record fields. Opaque objects nested inside returned data also need an explicit representation before they can be exposed.

## Fourth milestone — callbacks and larger projects

1. [x] **Check callback inputs.** [PureScript](src/Language/PureScript/Make/Npm.hs) sends the callback's arity, known inputs, return type and effect information. For an unannotated identity function it sends the relationship between the input and result. [TypeScript](npm-interop/checker.ts) checks an arrow at the call site, using the package declaration to infer its parameters. The compiler checks the original body again with that signature.
2. [x] **Adapt callbacks.** The adapter applies the curried function to each argument and runs the final effect once per invocation. A nullary JavaScript callback takes `Unit` on the PureScript side. Direct calls returning `void` or `Promise<void>` discard the JavaScript value, giving `Effect Unit` or `Effect (Promise Unit)`.
3. [x] **Handle exceptions and cancellation.** Include [JS.Npm.Async](npm-interop/support/JS/Npm/Async.purs) and its JS companion alongside `JS.Npm`. Use `attempt action { onSuccess, onThrow }` to catch a synchronous exception from an effect. Use `observe action { onSuccess, onThrow, onReject, onCancel }` for an `Effect (Promise a)`. Running the observer starts the action and returns an idempotent cancel effect. The first handler to run wins. A late rejection is consumed. Cancellation stops delivery of the result. To abort underlying work, call the package's cleanup function in `onCancel`.
4. [x] **Share checker state.** One [lazy session](src/Language/PureScript/Make/NpmSession.hs) per `purs compile` serves all npm modules over newline-delimited JSON. Requests are serialized and each has a two-minute deadline. A failed worker is discarded. Non-npm builds never launch Node. The [project](npm-interop/project.ts) reuses parsed declarations and module resolutions within that process, checking contents, manifests, lookup paths and symlinks. Its bounded caches include the compiler options and TypeScript version. Each new compiler invocation rechecks npm-dependent modules.
5. [x] **Verify package identity.** Resolve from each emitted module's directory. Compare the installed package roots for TypeScript and Node ESM after following symlinks. Reject a missing runtime file, a different copy of a package and declarations from a separate `@types` installation. These checks cannot validate the truth of a package's declarations or changes made after compilation.

The [callback example](npm-interop/native/Callbacks.purs) uses Zod. The schema determines that `text` is a `String`. The transformation runs when `parse` runs.

```purescript
echo :: String -> Effect String
echo input = do
  schema <- Zod.string()
  same <- schema.transform(\text -> text)
  same.parse(input)
```

**Scope.** Pass callbacks directly to a named import or method. Inputs can be `String`, `Number` or `Boolean`. Results can be primitive values or effects returning a primitive or `Unit`. Use a concrete signature when the initial PureScript inference cannot determine the result or relate it to a parameter. Optional and rest inputs, callbacks in records and callback types without a single callable signature are outside this milestone.

## Fifth milestone — integrate the editor and build tools

1. [x] **Share resolution across the IDE.** Start `purs ide server` with `--npm-worker PATH` to share one lazy checker between editor requests and rebuilds. The [server](app/Command/Ide.hs) and compiler use the same project options, package identity checks and output directory. Requests without npm imports or lookups need no Node worker.
2. [x] **Index callable exports on demand.** The [symbol index](npm-interop/symbols.ts) uses one virtual namespace import per package lookup. It filters names, checks value availability and asks TypeScript for call signatures, JSDoc and declaration spans. It generates no bindings, writes no files and never executes package code.
3. [x] **Expose the index through editor commands.** Add `params.npm` to `complete` or `type`. Resolve an alias from the current module or supply the specifier for a new import. Existing completion responses include `documentation` and `definedAt`. The [IDE guide](npm-interop/IDE.md) includes runnable examples. An editor client must send the new parameter. This version indexes package exports only. Methods on intermediate objects remain outside the index.
4. [x] **Check editor buffers.** The [rebuild path](src/Language/PureScript/Ide/Rebuild.hs) type-checks direct calls and declared imports in saved files and unsaved buffers. Only a saved build emits code and updates the on-disk cache. Reuse the first pass's externs when all declarations are already exported.
5. [x] **Measure build behavior.** The [benchmark](npm-interop/benchmark.mjs) runs seven scenarios with installed packages and a local dependency whose declaration changes. It checks the emitted code after every successful build and verifies the expected diagnostic for the breaking change. See the [measurements and reproduction steps](npm-interop/BENCHMARK.md).
6. [x] **Build through Spago.** The [example](npm-interop/spago-example/spago.yaml) uses Spago's existing `--purs-args` option with the fork. This keeps the npm worker opt-in and leaves stock compiler workspaces unchanged.

## Sixth milestone — reuse successful npm checks across builds

1. [x] **Keep PureScript inference in the loop.** Derive the complete batch again, including literals, callbacks and references to earlier calls. A [cache hit](npm-interop/cache.ts) reuses emitted JS and inferred types. PureScript still checks the result against the current module and its dependents.
2. [x] **Validate the inputs.** Match the exact request, output location, checker sources, worker entry point, TypeScript implementation, options and Node environment. Replay the [project snapshot](npm-interop/project.ts) using file contents, directory lookups, missing paths and symlinks. Resolve JavaScript again with Node and verify that declarations and runtime still belong to the same installed package. Set up the output ESM manifest before resolving imports.
3. [x] **Keep storage local and optional.** The [CLI](app/Command/Compile.hs) uses one replaceable JSON file per npm module. Only a successful whole TypeScript batch can replace it. A missing, invalid or oversized entry triggers a full check. Write failures leave the current result usable. The IDE keeps in-memory project reuse and leaves disk reuse to the CLI. Plain PureScript builds need no worker.
4. [x] **Test invalidation.** Cover edited and missing dependencies, unchanged timestamps, newly installed packages, worker edits, corrupt storage, downstream type errors and the transition from an IDE rebuild to the CLI. See the [incremental](npm-interop/incremental.test.mjs), [snapshot](npm-interop/snapshot.test.ts) and [IDE](npm-interop/ide.test.mjs) tests.
5. [x] **Measure the tradeoff.** Run the [same scenarios](npm-interop/BENCHMARK.md) with reuse enabled and disabled. Check each module’s hit or miss, run the generated code, and require the expected error on a breaking declaration change.

## Design boundaries

- PureScript controls effects and the representation of values it exposes. TypeScript resolves packages, overloads and instantiated generics. No reimplementation of the TS type system.
- Start with named ESM functions and primitive arguments. An `Int` can be passed as a JS number. A JS number alone cannot justify an `Int` result. Keep JS calls effectful by default.
- Preserve omitted properties, `undefined` and `null` separately. Explicitly copy mutable values or keep them opaque. Require an explicit unsafe choice for `any`.
- A successful check establishes compatibility with installed declarations. Include runtime tests for misleading declarations, exceptions and mutation. Never assume a declaration proves purity or runtime behavior.
- Resolve calls using argument types before checking the expected result. Do not let a contextual result type or a cast hide an incompatible API.

## Decisions to revisit before generalizing

- Should direct JS calls require an explicit marker to distinguish them from ordinary application and record access?
- How should projects pin TypeScript, choose module resolution and configure the worker?
- Which unions can safely become native PureScript values, and which need a runtime discriminator or user-supplied decoder?
