# 受限建筑程序 ProgramV1

`@bewright/runtime` 提供版本化的 JSON 建筑程序格式与公开解析入口。当前本地实现包含 `program-schema.ts` 的严格类型、`program.ts` 的解析与静态校验，以及 `program-execute.ts` 的分步执行器；M4 已验收，M5 外部 Addon + CLI `connect` 已本地交付并通过隔离 BDS 真实 HTTP/WS 联调。**尚未发布、未线上部署、未验客户端或远端 WSS**；网络只在外部 Addon/CLI 层，SDK 不依赖它。最短本地上手见[开始创作](authoring-guide.md)、[CLI 参考](cli.md)、[Agent 连接桥实操](connect.md)与[建筑内容契约](buildings.md)；验收证据集中在[程序化建筑 SDK 开发路线图](bedrock-runtime-plan.md)与[隔离 BDS smoke 验证](bedrock-smoke.md)。

```ts
import {
  ProgramError,
  generateBuilding,
  generateBuildingSteps,
  parseProgram,
  type ProgramLimits,
  type ProgramV1,
} from '@bewright/runtime';

const limits: Partial<ProgramLimits> = { maxNodes: 2048, maxBlocks: 4096 };
const definition = parseProgram(programText, limits);
const { world, anchors, args, bounds } = generateBuilding(definition, { height: 3 });
```

`parseProgram(text, limits?)` 返回兼容 `BuildingDefinition` 的 `SteppedBuildingDefinition`（带合成的同步 `build` 与 `buildSteps`），因此同一份程序可直接用于 `generateBuilding`、`generateBuildingSteps`，以及通过 `@bewright/bedrock` 的 `startBuild` 分步生成和写入。只接受 JSON 文本；不支持 JS、注释、`eval` 或宿主对象访问。

## `ProgramV1` 格式

```ts
type Expr = number | string | ['+' | '-' | '*' | '%' | '<' | '==' | 'rand', Expr, Expr];
type Point = [Expr, Expr, Expr];

type Instruction =
  | { op: 'let'; name: string; value: Expr }
  | { op: 'repeat'; index: string; count: Expr; body: Instruction[] }
  | { op: 'if'; test: Expr; then: Instruction[]; else?: Instruction[] }
  | { op: 'fill'; min: Point; max: Point; block: string }
  | { op: 'set'; at: Point; block: string }
  | { op: 'anchor'; name: string; at: Point };

type ProgramV1 = {
  version: 1;
  id: string; // 小写 slug，符合建筑 id 规则
  bounds: Box; // 半开局部范围，min < max，坐标限 ±1,000,000
  params?: Record<string, { type: 'int'; default: number; min: number; max: number }>;
  body: Instruction[];
};
```

所有对象都执行严格键白名单：未知键、缺失必需字段、错误类型都是以 `INVALID` 拒绝的静态错误，而不是被忽略。`params` 的每个参数必须有 `type: "int"`、`default`、`min`、`max`，三者都是安全整数且 `min <= default <= max`。

### 表达式与变量

- 数值必须是安全整数；点/坐标位置的字面量和边界限制在局部坐标 `±1,000,000`，运行时求值后的坐标也必须是该范围内的安全整数。
- 字符串是变量引用。变量名必须匹配 `[A-Za-z_][A-Za-z0-9_]*`，且不能是 `__proto__`、`prototype`、`constructor` 或其它 `Object.prototype` 属性。
- 按词法作用域先声明后使用；同一作用域不允许重名；`if` / `repeat` 的体创建子作用域（不能泄露到外层），子作用域可以遮蔽外层同名变量。函数参数（`params`）和可选 `seed` 位于根作用域。
- 二元表达式 `[op, left, right]` 只允许 `+ - * % < == rand`。算术按整数计算；比较结果为 `1`（真）或 `0`（假）；除数为 0、非安全整数溢出等是 `RUNTIME` 错误。
- `rand` 返回 `[left, right)` 内的确定性整数，要求 `left < right`；随机源只由可选整数参数 `seed` 初始化，不调用宿主/环境随机数。
- `seed` 是可选参数：程序未在 `params` 声明时，返回定义补一个默认 `1` 的整数 `seed` 参数并可在根作用域读取；若程序自行声明了 `seed`，沿用该声明的默认值和范围。调用者可在 `generateBuilding(definition, { seed })` / `startBuild` 的 `params` 中覆盖。

### 指令

| 指令 | 语义 |
|---|---|
| `let` | 在当前作用域声明变量并求值 `value`；不可重复声明，不可先用后声明。 |
| `repeat` | 求值非负整数 `count`；创建子作用域并以变量 `index` 依次绑定 `0..count-1` 执行 `body`；总次数受 `maxIterations` 约束。 |
| `if` | `test !== 0` 时执行 `then`，否则执行可选 `else`；两个分支各自拥有独立子作用域。 |
| `fill` | 用 `block` 填充局部半开盒 `[min, max)`（与 BEWRIGHT `Structure.fill` 一致，每轴要求 `min < max` 且都在 `bounds` 内），包含显式空气。 |
| `set` | 在局部坐标 `at` 用 `block` 写入单格；位置必须在 `bounds` 内。 |
| `anchor` | 在局部坐标 `at` 声明命名锚点；名称匹配 `[A-Za-z][A-Za-z0-9_-]*`，必须在 `bounds` 内且不能重复；数量受 `maxAnchors` 约束。 |

`block` 必须是命名空间标识符 `namespace:name`（小写字母、数字、`_`、`.`、`-` / `/`，且恰有一个冒号）。解析只校验名称形状；方块实际是否能由当前版本/宿主解析、是否受业务规则允许，由执行宿主和适配器决定。

## 限制与预检

`ProgramLimits` 的所有字段均必填，但 `parseProgram` 的第二个参数可只给需要覆盖的字段。**默认值只能调低，不能调高**：负数、非整数、未知键、`opsPerStep` 为 `0` 或超过默认值的覆盖会以 `INVALID` 拒绝；其余字段允许调到 `0`（例如用 `maxBytes: 0` 或 `maxAnchors: 0` 禁用对应能力）。 `DEFAULT_PROGRAM_LIMITS` 是冻结对象，每次解析使用独立的冻结副本，调用方无法改写默认限额。

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `maxBytes` | `65536` | 输入 JSON 文本的 UTF-8 字节上限（纯 JS 计算，不依赖 `TextEncoder`，在 `JSON.parse` 前检查）。 |
| `maxDepth` | `32` | JSON 容器嵌套深度上限（在 `JSON.parse` 前预扫描，忽略字符串内的括号）。 |
| `maxNodes` | `4096` | 解析后 JSON 值节点总数上限（包含对象、数组和标量值）。 |
| `maxOperations` | `100000` | 执行期间累计指令/表达式操作上限，由执行器强制。 |
| `maxIterations` | `4096` | 执行期间累计循环迭代次数上限，由执行器强制。 |
| `maxBlocks` | `32768` | 模型写入格数上限（显式空气也计数），由执行器在写入前检查。 |
| `maxChunks` | `64` | 触及的 16³ 模型 chunk 数上限，由执行器检查。 |
| `maxAnchors` | `128` | 命名锚点数量上限，由执行器检查。 |
| `opsPerStep` | `128` | 每个协作步骤最多累计的工作量，达到后在下一个让出点 `yield`；由执行器用于分步驱动。 |

解析阶段不执行程序、不分配模型；`generateBuildingSteps` / `startBuild` 执行时累计运行时上限，超限以 `LIMIT` 拒绝。`maxBlocks` 在模型生成/写入前检查，不能限制单步 JS 的计算时间或内存分配；执行器的单步仍是不可抢占的同步代码。

## 错误 `ProgramError`

```ts
class ProgramError extends Error {
  readonly code: 'SYNTAX' | 'INVALID' | 'LIMIT' | 'RUNTIME';
  readonly path: string; // JSONPath 风格：$、$.body[0].at[1]
}
```

- `SYNTAX`：文本不是合法 JSON。
- `INVALID`：结构、键白名单、类型、限制选项、坐标/标识符、变量作用域等静态校验失败。
- `LIMIT`：字节、深度、节点或执行期资源上限超限。
- `RUNTIME`：执行时求值/写入错误（除零、非法 `rand` 区间、负重复次数、超出 `bounds`、重复锚点、算术溢出等）。

解析或静态校验失败时不会返回定义、不会生成或写入任何方块。

### `parseProgram` 与 `startBuild` 的错误映射

- `parseProgram(text, limits?)` 的 `SYNTAX` / `INVALID` / `LIMIT` 解析与静态校验错误直接同步抛出 `ProgramError`；直接使用 `generateBuilding` / `generateBuildingSteps` 时，执行器抛出的 `ProgramError`（`RUNTIME` / 运行时 `LIMIT` / `INVALID`）也原样传出。
- 定义交给 `@bewright/bedrock` 的 `startBuild(definition, options)` 后，生成/执行期间的 `ProgramError` 通过 `job.done` 拒绝为 `BuildError`，其 `code` 为 `INVALID`，`cause` 保留原始 `ProgramError`，`reason` 为生成失败说明，`stats` 与 `phase` 记录失败时状态。`startBuild` 自身的同步调用者选项错误仍直接抛 `BuildError('INVALID')`。
- 因此调用方需要区分程序静态错误（`ProgramError`）与写入任务失败（`job.done` 的 `BuildError`，从 `cause` 可取回 `ProgramError` 或其它原始错误）。

## 两个完整示例

### 示例 1：带参数、分支与循环的墙

```json
{
  "version": 1,
  "id": "program-wall",
  "bounds": { "min": [-2, 0, -2], "max": [2, 6, 2] },
  "params": {
    "height": { "type": "int", "default": 3, "min": 1, "max": 5 },
    "seed": { "type": "int", "default": 1, "min": 1, "max": 2147483647 }
  },
  "body": [
    { "op": "fill", "min": [-2, 0, -2], "max": [2, 1, 2], "block": "minecraft:stone" },
    { "op": "let", "name": "h", "value": "height" },
    {
      "op": "repeat",
      "index": "i",
      "count": "h",
      "body": [
        { "op": "let", "name": "row", "value": ["+", "i", 1] },
        {
          "op": "if",
          "test": ["<", "i", 2],
          "then": [
            {
              "op": "fill",
              "min": [-2, "row", 0],
              "max": [2, ["+", "row", 1], 1],
              "block": "minecraft:stone_bricks"
            }
          ],
          "else": [{ "op": "set", "at": [0, "row", 0], "block": "minecraft:glass" }]
        }
      ]
    },
    { "op": "anchor", "name": "entrance", "at": [0, 1, -2] }
  ]
}
```

### 示例 2：可选种子与 `rand` 的单格地标

```json
{
  "version": 1,
  "id": "program-floor",
  "bounds": { "min": [0, 0, 0], "max": [6, 1, 6] },
  "body": [
    { "op": "let", "name": "x", "value": ["rand", 0, 6] },
    { "op": "let", "name": "z", "value": ["rand", 0, 6] },
    { "op": "set", "at": ["x", 0, "z"], "block": "minecraft:gold_block" },
    { "op": "anchor", "name": "spawn", "at": [0, 0, 0] }
  ]
}
```

两个示例都可直接 `parseProgram(JSON.stringify(program))`，再用 `generateBuilding` / `generateBuildingSteps` 或 `startBuild` 驱动。第二个示例未声明参数，默认 `seed=1`；可用 `{ seed: 7 }` 覆盖并得到可复现的不同结果。

## 纯几何内容边界

建筑程序只描述**局部几何模型和命名锚点**，不负责方块业务授权：它不能决定玩家权限、保护区/领地规则、服务器方块白名单、世界边界授权、实体或容器业务规则，也不会调用宿主命令、网络或文件系统。`ProgramLimits` 只约束解析/解释执行；宿主/调用方必须自行完成场地选址、授权（如 `allowedBounds`、`dimension.heightRange`）和方块状态/业务校验。SDK 不依赖 `server-net`，外部 Addon/CLI 连接层负责网络。

执行失败或取消**不回滚**已写入世界的方块；部分写入按 M3 写入器契约保留，调用方需按自己的备份/清理策略处理。
