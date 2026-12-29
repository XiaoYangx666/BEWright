# 文档索引

Agent 从根目录 [AGENTS.md](../AGENTS.md) 开始，再按任务读取。本文档描述入口和责任，不存放某次建筑的完成状态。

## 用户与创作文档

| 文档 | 回答的问题 |
|---|---|
| [开始创作](authoring-guide.md) | 一页上手 `createScene`、高频签名、坐标/状态坑与最短命令闭环 |
| [建筑内容契约](buildings.md) | manifest、参数、视图、分片和检查函数怎样声明？ |
| [公共创作能力](authoring.md) | 哪些通用几何与校验可复用，坐标如何解释？ |
| [CLI 参考](cli.md) | 命令有哪些参数、默认值、输出与副作用？ |
| [多建筑导入](cli.md#用清单导入多个建筑) | 怎样用同一份清单新建地图、覆写某个建筑或重新生成整图？ |
| [源码打包](cli.md#bewright-pack---layout-file) | 怎样把多建筑地图交给别人继续编辑和重建？ |
| [执行流程](agent-workflows.md) | 如何准备环境、生成、观察、交付，以及失败后先查哪里？ |
| [游戏验收](game-acceptance.md) | 怎样记录实际加载、外观和通行结果？ |

## 世界格式与专项工具

| 文档 | 回答的问题 |
|---|---|
| [Java 导出](java-world-export.md) | 新世界输出路径、坐标与版本边界是什么？ |
| [已有世界区域只读检查](region-inspection.md) | `world inspect` 的区域提取、俯视 SVG、三视图与特殊/不支持数据标记 |
| [已有世界局部修改](local-edit.md) | `world edit` 的规格、dry-run、新副本修改、回读验证与幂等 |
| [通用区域三视图](region-views.md) | 任意模型的等距、去顶内部与立面切片 PNG 渲染、坐标与颜色约定 |
| [放置计划导出](placement-plan.md) | `compilePlacementPlan` 的版本化 JSON 契约与合并规则 |

## 工具维护与设计记录

| 文档 | 回答的问题 |
|---|---|
| [架构](architecture.md) | 行为属于哪个模块，应定位哪些实现与测试？ |
| [Bedrock 存档层](bedrock-save-layer.md) | 纯 TypeScript LevelDB/世界读写实现什么、省略什么、如何验证，性能如何？ |
| [多包边界与存档迁移记录](world-io-refactor.md) | TypeScript 多包边界、建筑与地图交互、存档迁移历史与验收口径 |
| [TODO](todo.md) | 已确认的框架缺陷、检查覆盖缺口与修复验收要求是什么？ |

## 文档维护规则

- 参数细节以 CLI 参考为主，内容字段以内容契约为主；工作流只串联步骤，避免复制整张参数表。
- 文档与运行结果不符时，核对对应 `src/cli/commands/`、公共类型和测试；不要依据旧报告修改当前实现。
- 所有命令示例默认在仓库根执行，首选 Bun 1.5.0+ 先编译后用 `bun dist/cli/index.js ...`（已构建产物也兼容 `node dist/cli/index.js ...`，要求 Node.js 23.6+）；安装包提供 `bewright` 命令。`<id>`、`<name>`、`<世界目录>` 是占位符，需替换；命令中的 `demo-arch` 是源码仓库自带的示例。
- 变更命令行为时同步更新 CLI 参考和受影响工作流；变更公共类型时同步更新内容契约或 authoring 文档。
- 删除已经完成迁移的旧路径对照；仍被使用的兼容字段、历史交付记录与数据来源保留，并标明适用范围。
