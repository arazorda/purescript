# Checked npm builds

Milliseconds, averaging the medians of two rounds of three fresh workspaces. The rounds alternate between the compilers. "Before" is `0f91f0c9`, the last commit before the simplification.

| Build | Before | Now |
|---|---:|---:|
| Cold build | 2,365 | 870 |
| Unchanged | 279 | 137 |
| Edit plain PureScript | 282 | 138 |
| Add a marked call | 637 | 341 |
| Compatible declaration edit | 613 | 334 |
| Breaking declaration edit | 610 | 337 |
| Restore compatible declaration | 279 | 138 |

`purs` takes about 67 ms on an unchanged project without npm imports. An unchanged npm build also starts one worker and rechecks file contents, resolution paths and Node's choice of runtime package. It does not load TypeScript. Editing a call or a declaration rechecks only the affected module.

## Measurement

Apple M4 Pro, macOS arm64, a Stack `--fast` build, Node 26.15.0 and TypeScript 5.9.3. The fixture has five npm modules using nanoid, marked, Zod and a local package, plus one plain module. Each workspace runs the seven builds in order. Wall time covers compiler startup through exit. Cold means no output directory, while operating system and Node caches stay warm.

After the [initial setup](../PLAN.md#current-status-and-how-to-run-it), run this from the repository root. The argument is the number of workspaces.

```sh
stack exec -- npm --prefix npm-interop run bench -- 3
```

Set `PURS` to measure another compiler. Samples from earlier milestones, including worker memory, are in [baseline.csv](bench/baseline.csv) and [incremental.csv](bench/incremental.csv).
