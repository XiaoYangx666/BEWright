# Procedural Maze

Deterministic seeded maze example for the stepped building generator
(`defineSteppedBuilding` / `generateBuildingSteps`) in `@bewright/runtime`.

Parameters:

| Parameter | Default | Allowed |
|---|---|---|
| `seed` | `1` | any integer |
| `width` | `15` | odd integer `5..63` |
| `depth` | `15` | odd integer `5..63` |
| `wallHeight` | `3` | integer `2..6` |

The full generated box (`width × wallHeight+1 × depth`) is filled: floor
`y=0` is `minecraft:stone`, walls are `minecraft:stone_bricks`, and passages
`y=1..wallHeight` are explicit `minecraft:air`. An iterative DFS with a local
deterministic PRNG connects every cell; `seed` is normalized to a `uint32`
(`seed >>> 0`). DFS yields after every 8 work units, counting both visiting a
new cell and backtracking by popping the stack. Anchors `entrance` (`[1,1,0]`)
and `exit` (`[width-2,1,depth-1]`) sit on opposite `z` boundaries; paths also
carve the boundary cells there.

Generator steps (`.next()` calls to completion, including final result; seed 7):

| `width × depth × wallHeight` | Steps |
|---|---:|
| `5 × 5 × 2` | 6 |
| `7 × 9 × 4` | 12 |
| `15 × 15 × 3` | 28 |
| `63 × 63 × 6` | 304 |

Commands from the repository root:

```sh
bun dist/cli/index.js check ./examples/procedural-maze
bun dist/cli/index.js build ./examples/procedural-maze --param width=21 --param depth=21 --param wallHeight=4 --param seed=7
bun dist/cli/index.js preview ./examples/procedural-maze --name procedural-maze
```

`building.ts` also works with `generateBuildingSteps(maze, params)` for
cooperative step-by-step driving, or `generateBuilding(maze, params)` for the
synchronous CLI-compatible path. CLI check/build does not expose anchor outputs;
read anchors from the runtime result.
