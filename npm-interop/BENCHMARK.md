# Checked npm builds

The median unchanged build dropped from **1,875 ms to 304 ms** with the npm cache enabled. That saved **84%** of wall time on this five-module fixture. The maximum worker memory on unchanged builds fell from 586 to 163 MiB.

## Milestone 6 results at `817e1031`

The same compiler ran three fresh workspaces with `--no-npm-cache` and three with the default cache. Each workspace went through the seven builds below in order. Times are medians in milliseconds. Worker memory is peak resident memory in MiB across the three runs.

| Build | Off (ms) | On (ms) | Hits | Off (MiB) | On (MiB) |
|---|---:|---:|---:|---:|---:|
| Cold build | 2,323 | 2,374 | 0/5 | 611.4 | 582.3 |
| Unchanged | 1,875 | 304 | 5/5 | 586.0 | 162.9 |
| Edit plain PureScript | 1,874 | 303 | 5/5 | 574.7 | 171.3 |
| Add a marked call | 1,841 | 665 | 4/5 | 586.7 | 309.1 |
| Compatible declaration edit | 1,887 | 632 | 4/5 | 588.2 | 300.7 |
| Breaking declaration edit | 1,918 | 630 | 4/5 | 575.1 | 307.5 |
| Restore compatible declaration | 1,899 | 298 | 5/5 | 582.5 | 171.8 |

Cold builds took 2,282–2,483 ms with the cache off and 2,350–2,589 ms with it on. Every cold build checked all five modules. Unchanged builds took 1,861–1,903 ms and 303–314 ms respectively. The samples describe this workload on one machine.

Each invocation still starts one worker and performs PureScript inference. A hit rechecks file contents, resolution paths and Node's choice of runtime package. It skips creating a TypeScript program and emitting the adapter again. Editing a call or a declaration invalidated only the affected module. A failed check kept the last successful entry, which became usable again when we restored the declaration.

The [42 build samples](bench/incremental.csv) cover 36 successful builds with **450 runtime checks**. All six breaking edits produced the expected `NpmImportError` for `string | undefined`. The runner also checks which modules hit the cache. Counts of type-checked calls include only successful responses.

A separate run with `--copies 2` checked the same behavior with ten npm modules. All ten checks were reused on the unchanged build. Adding a call rechecked one module. Changing the shared declaration rechecked both consumers and left the other eight checks reusable.

## Fixture and measurement

We used an Apple M4 Pro with 24 GiB of memory, macOS arm64, the Stack `--fast` build of this PureScript 0.15.17 fork, Node 26.14.0, TypeScript 5.9.3 and Spago 1.0.4. The fixture uses nanoid 5.1.16, marked 18.4.2, Zod 4.6.7, a local package with editable declarations and a plain PureScript module. Runtime checks call the exported PureScript functions in a fresh Node process and include a check that invalid input throws a Zod error.

Wall time covers compiler startup through exit. Setup, dependency fetching and runtime checks are excluded. Cold means no existing output directory. Operating system and Node caches were left intact. The original runner recorded the larger of the kernel high-water mark and periodic RSS samples. The [current worker](bench/worker-metrics.mjs) reads both at each reply. The table gives the maximum across runs and excludes compiler memory. Results depend on the machine and the workload.

The [Milestone 5 baseline](bench/baseline.csv) recorded a 2.47 s cold build and a 1.90 s unchanged build. The table above compares both modes on the milestone 6 compiler.

## Reproduce

From the repository root after the [initial setup](../PLAN.md#current-status-and-how-to-run-it), run both commands.

```sh
stack exec -- npm --prefix npm-interop run bench -- --runs 3 --no-npm-cache --json "${TMPDIR:-/tmp}/npm-benchmark-off.json"
stack exec -- npm --prefix npm-interop run bench -- --runs 3 --json "${TMPDIR:-/tmp}/npm-benchmark.json"
```

Use an existing parent directory for the report. The [runner](benchmark.mjs) prints a summary and emits `purs-npm-benchmark/2` JSON with the environment, per-build metrics and a summary of median wall time, peak worker memory and cache hits. Version 2 records whether runtime verification passed and omits individual assertion counts and separate startup and shutdown timings. Use `--copies 2` to double the npm-backed modules, `--purs PATH` to select a compiler, or `--keep` to retain the temporary workspaces for debugging. The [runtime checks](bench/verify.mjs) verify emitted behavior after every successful build.
