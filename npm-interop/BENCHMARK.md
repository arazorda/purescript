# Checked npm builds

On a small workspace with five modules that use npm, the median cold build took **2.47 seconds**. Rebuilding without edits took **1.90 seconds**. All 21 compiler invocations started one worker and checked five batches, including builds with no edits or an edit confined to ordinary PureScript.

On the unchanged builds, the worker spent a median **1.66 seconds** responding to those batches. The compiler starts a new checker for every invocation and rechecks npm-dependent modules to catch declaration changes. Sharing a project within a build saves parsing, but that state ends when the compiler exits. The next performance experiment should measure reuse across builds while preserving detection of dependency-only changes.

## Local baseline

Three runs on an Apple M4 Pro with 24 GiB of memory, macOS arm64, the Stack `--fast` build of this PureScript 0.15.17 fork, Node 26.14.0, TypeScript 5.9.3 and Spago 1.0.4. The fixture uses nanoid 5.1.16, marked 18.4.2, Zod 4.6.7, a local package with editable declarations and a plain PureScript module. Each run starts with a fresh workspace and applies the following changes in order.

| Build | Median ms | Range ms | Peak worker MiB | Direct calls checked | Runtime checks |
|---|---:|---:|---:|---:|---:|
| Cold | 2,467 | 2,409–2,501 | 611.4 | 18 | 12 |
| Unchanged | 1,904 | 1,896–1,911 | 581.2 | 18 | 12 |
| Edit plain PureScript | 1,870 | 1,849–1,901 | 596.3 | 18 | 12 |
| Add a marked call | 1,902 | 1,817–1,926 | 604.5 | 19 | 13 |
| Compatible declaration edit | 1,941 | 1,878–2,067 | 584.3 | 19 | 13 |
| Breaking declaration edit | 1,940 | 1,898–2,035 | 607.2 | 18 | Skipped |
| Restore compatible declaration | 1,887 | 1,853–2,003 | 599.2 | 19 | 13 |

The [21 samples](bench/baseline.csv) include a separate count for explicit imports. Direct calls count results in successful batches. Runtime checks count calls to compiled PureScript exports in a fresh Node process and include a check that invalid input throws a Zod error. All **225 runtime checks** passed across 18 successful builds. The other three builds correctly failed with `NpmImportError` when the fixture's declared return type changed from `string` to `string | undefined`. Restoring the declaration fixed the build each time.

Wall time covers compiler startup through exit. Setup, dependency fetching and runtime checks are excluded. Cold means no existing output directory. Operating system and Node caches were left intact. The [instrumented worker](bench/worker-metrics.mjs) runs the regular checker and records peak resident memory using the larger of the kernel high-water mark and periodic RSS samples. The table gives the maximum across runs and excludes compiler memory. Results depend on the machine and the workload.

## Reproduce

From the repository root after the [initial setup](../PLAN.md#current-status-and-how-to-run-it), run the following command.

```sh
stack exec -- npm --prefix npm-interop run bench -- --runs 3 --json "${TMPDIR:-/tmp}/npm-benchmark.json"
```

Use an existing parent directory for the report. The [runner](benchmark.mjs) prints a summary and emits JSON containing the environment, each sample and aggregate statistics. Use `--copies 2` to double the npm-backed modules, `--purs PATH` to select a compiler, or `--keep` to retain the temporary workspaces for debugging. The [runtime checks](bench/verify.mjs) verify emitted behavior after every successful build.
