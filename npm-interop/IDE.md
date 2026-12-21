# Using npm imports with `purs ide`

Use the compiler fork on your PATH. Install dependencies and build the [examples](../PLAN.md#current-status-and-how-to-run-it) first. From `npm-interop`, start the server in the same workspace as the build.

```sh
purs ide server --npm-worker "$PWD/worker.ts" --output-directory output \
  'native/*.purs' 'support/**/*.purs' 'spago-example/.spago/p/effect-4.0.0/src/**/*.purs' 'spago-example/.spago/p/prelude-6.0.2/src/**/*.purs'
```

Use a trusted worker script. The server starts one worker on the first npm request. Rebuilds and symbol lookups share its TypeScript project until the server exits. Without `--npm-worker`, ordinary IDE operations still work and npm requests report how to enable them.

## Try it from a second terminal

```sh
echo '{"command":"load"}' | purs ide client
echo '{"command":"complete","params":{"currentModule":"Direct","npm":{"alias":"Marked","prefix":"pars"}}}' | purs ide client
echo '{"command":"type","params":{"currentModule":"Direct","npm":{"alias":"Marked"},"search":"parse"}}' | purs ide client
echo '{"command":"rebuild","params":{"file":"native/Direct.purs"}}' | purs ide client
```

The first lookup lists callable exports starting with `pars`. The exact lookup returns the installed `parse` declaration, including overloads. Clients can use `documentation` for hover and `definedAt` for go-to-definition. Point the editor at `definedAt.name`, an absolute file path. Both `start` and `end` hold one-based `[line, column]` pairs in the declaration file. Columns count UTF-16 code units. The end is exclusive.

## Client protocol

Ordinary `complete` and `type` commands retain their existing behavior. Editors opt in to npm lookup by including `params.npm`. The server does not infer a package from a cursor position.

- Supply `currentModule`. The compiler and server resolve imports next to the emitted module, for example `output/Direct`, even before the directory exists.
- Choose exactly one of `npm.alias` and `npm.specifier`. An alias uses the AST from the last load or successful rebuild. For a new import in an incomplete buffer, send the package name or subpath directly.
- For `complete`, `npm.prefix` is case-sensitive and defaults to the empty string. `npm.limit` defaults to 100 and accepts 1 through 500. The editor's `options.maxResults` can reduce that limit. npm queries use prefix order by name. PureScript matchers and declaration filters apply to ordinary queries.
- For `type`, supply `params.search` as the exact exported name. Unknown names yield an empty list. Missing packages, unknown aliases and invalid requests yield errors.

```json
{"command":"complete","params":{"currentModule":"Main","npm":{"specifier":"nanoid","prefix":"nano","limit":5}}}
```

The response uses the existing completion format. `module` is the package specifier and `declarationType` is `value`. Both `type` and `expandedType` contain TypeScript signatures. A callable export can still require inputs or return values outside the compiler's supported subset. Use a rebuild to verify the specific call and infer its PureScript result.

## Diagnostics while typing

Send source text with a `data:` prefix and the source path as `actualFile`. The server checks both declared npm imports and direct calls. It keeps the last emitted JavaScript, externs and build cache intact. A normal rebuild from a saved file emits code. The IDE uses its in-memory project and leaves `.npm-cache` alone. After a saved npm rebuild the next CLI build still validates the packages, even if the PureScript source has stayed the same.

```json
{"command":"rebuild","params":{"actualFile":"native/Direct.purs","file":"data:module Direct where\nimport Effect (Effect)\nimport npm \"marked\" as Marked\nbad :: Effect String\nbad = Marked.parse(42, { async: false })\n"}}
```

This reports an `NpmImportError` at the call on line 5. After a package upgrade the next lookup or rebuild rechecks declarations and package resolution. The [socket tests](ide.test.mjs) cover edits, diagnostics and multiple installed package versions.
