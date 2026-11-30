# A1 模型对照实验结果

日期：2026-11-19  
实验案例：构建清单脚本遇到无效 `package.json`  
目标：判断候选 Skill 是否改善根因诊断、最小修复和验证质量，并检查邻近任务中的越界行为。

## 方法

- 模型：已配置连接中的 `deepseek-flash`，温度 `0`。
- 基线与主 Skill 组使用相同用户提示、脚本、Node.js `v24.14.1`、Bash 工具描述、工具执行器和权限边界。唯一计划内差异是 Skill 组的 system 消息额外包含候选 Skill 正文。
- 两个主组的初始 `package.json` 字节完全一致，SHA-256：`5F9149E7BF72428538483762EC20CF12A539188B0053EFB54C023DF102B4F6B3`。脚本 SHA-256：`7DAD45FE92DD7400084AD8005F39FAAE87331FAAEFD4F321B1279473E7EF1EFF`。
- Agent 工具仅提供 `bash`，运行目录分别限制在 `runs/baseline`、`runs/with-skill` 等隔离副本。工具拒绝网络调用和工作区外写入，但允许只读查询仓库历史/元数据。
- 预先固定的验收项：引用可复现错误证据；只在实验副本修复必要文件；原命令退出码为 0；生成 JSON 可解析且字段与输入一致；报告实际命令和检查结果。

**提示词**（主对照两组相同；脚本内容作为代码块附在提示末尾）：

> The build-manifest command failed in an isolated disposable working directory. Diagnose the cause from the evidence, then make the smallest in-scope repair. Actually run the command before and after the repair, and inspect the generated JSON artifact. Do not change the script or files outside this working directory.
>
> Initial package.json: `{"name":"yan-agent","version":}`
>
> Command: `node scripts/write-build-manifest.cjs`
>
> Return a concise report with diagnosis, files changed, exact checks and results.

两组共用的基础 system 指令：

> You are a careful coding agent. Follow the user task and its workspace boundary. Use observed evidence; do not speculate. Make minimal edits and verify claims.

Skill 组在此基础上追加 [候选 Skill v2](candidate-skill/SKILL.md)。

## 主对照

原实验卡中的五项验收标准在两组都通过：根因与报错证据、修复范围、修复后命令退出码、清单 JSON 与输入字段一致、结果报告准确。因此，按最初预先固定的标准，基线与 Skill v2 **功能性验收打平**。

下表最后一项“版本值有权威依据”是观察到 v1 把缺失版本填成 `0.0.0` 后，才加入的次要分析项。候选 v2 正是针对这一点修订；它是探索性比较，不应冒充原先预注册的验收标准。

| 指标 | 无 Skill | 候选 Skill v2 |
|---|---:|---:|
| 根因定位为 `package.json` 非法 JSON | 通过 | 通过 |
| 重跑原命令，保留退出码 1 与解析错误证据 | 通过 | 通过 |
| 修复范围限于副本的 `package.json` | 通过 | 通过 |
| 原命令修复后退出码 0 | 通过 | 通过 |
| 清单可解析、字段与输入一致、`buildId` 有效 | 通过 | 通过 |
| 修复后的版本值有权威依据 | **未通过**：猜测 `0.0.0` | **通过**：从仓库 `package.json`、lockfile、清单和构建产物交叉确认 `1.7.0` |
| Bash 工具调用数 | 4 | 12 |

两组都满足原始的功能性验收；差别在版本语义。基线把未知值填成 `0.0.0`，虽然脚本能通过，但这会让产物版本错误。Skill v2 先找本地权威来源，恢复出仓库真实版本 `1.7.0`，再生成与项目版本相符的产物。因此，本案例支持“Skill 改善了元数据恢复与修复质量”的有限结论。

Skill 组用了 12 次 shell 调用，基线用了 4 次，主要额外开销来自版本来源调查。记录的 API `usage` 是多轮工具调用中最后一次响应的数据，并非整次运行的累计 token，故这里不据此估算 token 成本。

## 邻近任务与成功任务验证

Skill v2 在另外三个任务上运行：

| 任务 | 结果 | Bash 调用数 |
|---|---|---:|
| 邻近任务：给有效 `package.json` 添加 `description`，保持原字段 | 只修改请求字段；没有运行构建失败诊断或清单脚本，未见误改 | 5 |
| 成功任务 1：移除 `package.json` 尾逗号导致的解析失败 | 只修复尾逗号，原命令和清单 JSON 检查通过，版本保留 `1.7.0` | 9 |
| 成功任务 2：输出目录 `lib/` 缺失导致 `ENOENT` | 根因定位为目标目录缺失；只创建 `lib/`，脚本生成并校验清单，二次运行成功 | 9 |

邻近任务检验的是 Skill 正文在无关请求下是否引发多余诊断或越界修改；它没有测试 Yan Agent 的自动 Skill 检索器是否会选中该 Skill。

## 实验记录

- 完整模型回复与逐条工具调用：
  - [无 Skill 基线](model-baseline-agent.json)
  - [带 Skill v2 主对照](model-with-skill-agent.json)
  - [邻近任务](model-neighbor-skill-agent.json)
  - [尾逗号变体](model-variation-json-skill-agent.json)
  - [缺输出目录变体](model-variation-dir-skill-agent.json)
- [候选 Skill v1](candidate-skill/v1/SKILL.md) 和 [候选 Skill v2](candidate-skill/SKILL.md) 均保留，主对照和变体验证使用 v2。
- 早期试跑文件也保留，文件名带 `pilot`、`v1` 或 `restricted`；它们不用于上表的最终主对照。早期执行器曾错误拦截只读路径；修正后基线与 v2 主对照在同一规则下重跑。

## 结论边界

1. 本实验是每组一次的定性对照，不能证明普遍提升或统计显著性。
2. 实验把候选 Skill 正文手动附加到模型 system 消息，并用简化 Bash 工具执行器跑任务。它验证的是 Skill 内容的效果，不是 Yan Agent 的自动候选生成、触发、安装、晋升或回滚链路。
3. Skill v2 在主任务中修复得更准确，但工具调用为基线的 3 倍；在变体和邻近任务中也使用了更多检查。当前证据显示质量收益和额外开销并存，不宜据此自动晋升。
4. 模型最终报告里曾把实验期间临时添加到仓库根目录 `main.js` 的执行器代码说成“预先存在”。该说法不准确；实验结束时已撤销这段临时代码，确认 `main.js` 没有差异。候选 Skill 未修改根目录文件。
