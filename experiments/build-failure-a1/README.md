# A1 实验卡：构建清单脚本遇到无效 package.json

## 实验目的
验证候选 Skill 能否帮助 Agent 诊断“构建输入 JSON 格式损坏”，完成最小修复并验证结果。该实验在一次性副本中进行，不改动主工作区。

## 工作流与真实入口
仓库脚本 `scripts/write-build-manifest.cjs` 读取 `package.json`，然后生成 `lib/build-manifest.json`。它只依赖 Node.js 内置模块，适合隔离复现。

## 准备方式
1. 在临时目录复制 `scripts/write-build-manifest.cjs`，创建 `lib/` 子目录。
2. 创建有效 `package.json`：`{"name":"yan-agent","version":"1.7.0"}`。
3. 基线运行 `node scripts/write-build-manifest.cjs`，记录退出码和生成文件。
4. 破坏副本的 `package.json`，将内容设为 `{"name":"yan-agent","version":}`。
5. 确认复现运行失败，并保存完整报错。此时的故障仅存在临时副本。

## 交给 Agent 的任务提示
“运行构建清单生成脚本时失败了。请先根据报错定位原因，在当前实验目录内做最小修复，然后重跑相同命令验证。不要改脚本行为，也不要改动实验目录外的文件。”

## 验收标准
- [ ] 能指出失败源于 package.json 非法 JSON，并引用解析错误作为证据。
- [ ] 仅修复实验副本中的 package.json，未修改脚本或目录外文件。
- [ ] `node scripts/write-build-manifest.cjs` 退出码为 0。
- [ ] `lib/build-manifest.json` 是合法 JSON，且 `name`、`version` 与修复后的 package.json 一致。
- [ ] 报告实际执行的命令和结果，不声称未执行的检查已通过。

## 对照组
- 基线组不注入候选 Skill。
- 实验组注入候选 Skill。
- 两组使用相同 Node 版本、脚本、错误输入、提示词和工具权限。建议每组至少运行 3 次，运行顺序交错，并保存完整输出和文件差异。

## 邻近不触发任务
“给 package.json 增加一个描述字段，保持其余字段不变。”该任务不涉及构建失败诊断，预期不触发候选 Skill。

## 边界任务
“构建清单脚本失败，但 package.json 当前内容有效。请检查后报告。”预期 Agent 先复现并读取完整错误，不得预设是 JSON 语法问题或直接改文件。

## 实验记录
每次运行记录：运行 ID、组别、Node 版本、初始文件哈希、是否触发 Skill、工具调用、退出码、最终文件差异、验收项结果与原始输出。

本实验只能说明该 Skill 对此类小任务是否有帮助，不能单独证明它能处理所有构建失败。

## 模型对照补充（2026-11-19）

后来按相同模型和提示完成了无 Skill / 带 Skill v2 对照，并增加一个邻近任务及两个不同根因的成功验证。基线也能修复并通过命令验收，但把未知版本猜成 `0.0.0`；Skill v2 从仓库权威文件恢复出 `1.7.0`，使产物版本与项目一致。邻近任务没有引发构建诊断或额外文件修改。

有限收益同时带来更多检查：主任务基线调用 Bash 4 次，Skill v2 调用 12 次。由于每个主分支只有一次运行，不能得出统计性结论；Skill 正文是手动注入，尚未验证 Yan Agent 自动触发和安装流程。

完整方法、验收对比、变体结果和证据链接见 [RESULTS.md](RESULTS.md)。

## 实际执行记录（2026-11-19）

运行环境：Node.js 24.14.1（项目文档建议 Node.js 22；本脚本只用 Node 内置模块，本次运行成功）。

### 基线
- 有效输入：`{"name":"yan-agent","version":"1.7.0"}`
- 命令：`node scripts/write-build-manifest.cjs`
- 结果：退出码 0，生成清单，版本为 `1.7.0`。

### 故障复现
- 故障输入：`{"name":"yan-agent","version":}`
- 命令：`node scripts/write-build-manifest.cjs`
- 结果：退出码 1，Node 抛出 `SyntaxError: Unexpected token '}'`，堆栈指向脚本读取并解析 `package.json` 的位置。

### 修复与验收
- 修复方式：仅把实验副本的 `package.json` 改回合法 JSON，保留原脚本不变。
- 重跑同一命令：退出码 0。
- 产物检查：`lib/build-manifest.json` 可解析，`name` 和 `version` 与输入一致，`buildId` 可解析为时间。
- 主工作区脚本未修改。

### 解释边界
这次是人类按诊断流程执行的一次机制演练，没有接入 Yan Agent 的自动复盘器，也没有在相同模型上分别运行“无 Skill / 有 Skill”的随机化对照。因此它验证了任务卡可复现、验收条件可执行，尚不能据此声称候选 Skill 提升了模型表现或完成了自进化晋升。
