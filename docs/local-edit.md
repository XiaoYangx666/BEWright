# 已有世界局部修改（新副本）

`bewright edit region` 对已有 Bedrock 存档（仅主世界）执行受检的局部主层方块修改。源存档始终只读；结果只写入一个明确指定的全新副本目录。默认 dry-run 只检查并输出差异，`--apply` 才复制并修改副本。

```sh
# 1) dry-run：比对预期方块、检查特殊数据、打印差异，不复制也不写入世界
bewright edit region --source /path/to/source --output /path/to/new-copy --spec edit.json --json

# 2) 对全新副本执行并回读验证
bewright edit region --source /path/to/source --output /path/to/new-copy --spec edit.json --apply --json
```

## 从局部模型安装或更新

`bewright/targets` 的 `applyModelCopy` 使用同一套副本、特殊数据保护和回读验证。`model` 与 `previous` 使用从零开始的局部坐标，`edit` 和 `protect` 使用世界坐标半开盒。普通单层 v1 模板可由 `readPlainV1(bytes)` 读取为 `{ structure, size }`。

```ts
import { applyModelCopy, readPlainV1 } from "bewright/targets";
const { structure: previous } = readPlainV1(oldBytes);
const { report, counters } = await applyModelCopy(source, newCopy, {
  model, previous,
  edit: { min: [17, 60, 3], max: [49, 76, 35] },
  protect: [{ min: [17, 76, 3], max: [49, 80, 35] }],
});
```

首次安装省略 `previous`，要求整个 `edit` 为空。更新时要求整个区域与 `previous` 一致，包括留空处；保护盒也必须为空。这里由模型独占整片空间：旧版有方块而新版留空时会清除旧方块。只向副本写入有差异的格子。需要保留原地形的局部覆盖请使用下方的逐格规格。

## 规格文件

```json
{
  "version": 1,
  "edit": { "min": [450, 11, 438], "max": [451, 12, 439] },
  "protect": [
    { "min": [449, 9, 437], "max": [450, 13, 440] },
    { "min": [451, 9, 437], "max": [452, 13, 440] }
  ],
  "changes": [
    {
      "position": [450, 11, 438],
      "expect": { "name": "minecraft:lantern", "states": { "hanging": 1 } },
      "set": { "name": "minecraft:soul_lantern", "states": { "hanging": true } }
    }
  ]
}
```

- `edit` 与 `protect` 是半开世界坐标 `[min, max)`，必须位于主世界 `Y -64..319`，单个范围体积上限 `2,000,000` 格。
- 每个 `changes` 坐标必须位于 `edit` 内，且不能落入任何 `protect` 范围；坐标不可重复。`expect` 是修改前必须精确匹配的完整方块状态，`set` 是目标完整状态（会按固定注册表校验）。
- `protect` 可省略。它和 `edit` 内未修改的格一起作为邻近/保护区回读比较。

## 检查与执行流程

1. **dry-run**（默认，无需 `--apply`）：读取源存档，不创建输出目录。报告包含每条修改的 `before`、`expect`、`set`、`action`，以及 `counts.toChange/alreadyApplied` 和特殊数据标记摘要。
2. **预期与特殊数据**：`expect` 不匹配且当前也不等于 `set` 时拒绝；`edit` 内出现实体、方块实体、待定刻、hardcoded spawn area、副层方块或未解析/不支持记录时拒绝。`protect` 内允许存在特殊数据，但之后必须验证其标记保持不变。
3. **新副本**：`--output` 必须不存在且真实路径位于源存档之外（解析符号链接父目录）。复制前会递归检查源世界，发现目录内符号链接、FIFO、设备等非常规条目会直接拒绝。`--apply` 独占创建新目标目录后逐个复制常规文件和目录，复制后再次确认副本真实路径没有落入源存档，再用纯 TypeScript 存档层修改副本；写入前以预期值载荷复核待改格并拒绝覆盖方块实体、副层或旧格式子区块等特殊数据。
4. **回读验证**：检查所有目标格等于 `set`、`edit` 内其余格与 `protect` 全部主层方块不变、编辑区与保护区的特殊数据标记不变，并回读源存档确认未被修改。独占创建后的任何失败只清理本次创建的副本目录；已存在的目标目录（包括他人目录）不会被覆盖或删除，源存档不受影响。
5. **幂等**：若目标格已经等于 `set`（例如对已修改副本重复应用，或部分已应用），计为 `alreadyApplied` 而不是冲突；对新副本重放不会产生额外写入（`applied: 0`）。输出仍必须是新的副本目录，不会覆盖已有目录。
6. **边界**：这是主层方块局部补丁，不是无损通用写回；特殊/不支持数据不会被改写，接触编辑区特殊数据时直接拒绝。未提供维度选择，仅支持主世界。

库入口：`parseLocalEditSpec`、`readLocalEditSpec`、`planLocalEdit`、`applyLocalEdit`，由 `bewright` / `bewright/targets` 公开导出。

## 离线演示步骤（示例）

以独立的离线快照及其新副本为例（不要在源快照上执行写入）：

```sh
cat > /tmp/edit.json <<'JSON'
{
  "version": 1,
  "edit": { "min": [450, 11, 438], "max": [451, 12, 439] },
  "protect": [
    { "min": [449, 9, 437], "max": [450, 13, 440] },
    { "min": [451, 9, 437], "max": [452, 13, 440] }
  ],
  "changes": [
    {
      "position": [450, 11, 438],
      "expect": { "name": "minecraft:lantern", "states": { "hanging": 1 } },
      "set": { "name": "minecraft:soul_lantern", "states": { "hanging": true } }
    }
  ]
}
JSON

# dry-run
bewright edit region --source /path/to/snapshot --output /tmp/edit-copy-1 --spec /tmp/edit.json --json

# apply 到全新副本
bewright edit region --source /path/to/snapshot --output /tmp/edit-copy-1 --spec /tmp/edit.json --apply --json

# 重复应用：以副本为源、再新建一个副本，应得到 applied=0
bewright edit region --source /tmp/edit-copy-1 --output /tmp/edit-copy-2 --spec /tmp/edit.json --apply --json
```

期望结果：第一次 `applied: 1`、`checks` 全通过、副本目标为 `minecraft:soul_lantern` 且周边保持不变；第二次 `applied: 0`、`alreadyApplied: 1`；源快照哈希不变。编辑区若包含方块实体等特殊数据，命令会拒绝且不生成输出副本。
