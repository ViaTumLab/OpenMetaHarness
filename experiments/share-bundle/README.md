# Agent Skill 自动沉淀与复用汇报包（含汇报页 + Schema + 实测数据 + 可运行源码）

本压缩包 **零外部 npm 依赖**，仅需系统自带浏览器即可查看汇报，仅需本地装有 Node.js（>= 18）即可直接运行原型与评测源码。

## 1. 查看汇报网页（无需联网 / 无需起服务）
直接双击打开根目录下的 **`index.html`**：
- 顶部支持 **5 页分页汇报** 切换，右上角支持切换 **「单页全览 / 导出 PDF」**；
- 第 2 页可一键切换 **全景总览 / FinQA / BFCL v4 / BIG-Bench Hard / RepoRepair** 实测对比表；
- 第 4 页底部可直接展开查看内嵌的两份完整 JSON Schema。

## 2. 运行原型与复现实验（`code/` 目录）

### A. 免 API Key 离线快速冒烟（1 秒跑完沉淀→门禁晋升→门控复用全链路）
```bash
node code/run-demo.cjs
```

### B. 接入真实大模型重跑完整多基准评测
1. 将 `code/.env.example` 复制为 `code/.env`，填入真实的 `URL` 与 `KEY`；
2. 执行以下命令（结果自动写入 `results/`）：
```bash
# 重跑 FinQA 单基准三组实测对照
node code/run-finqa-live.cjs

# 重跑 4 大 Benchmark × 5 方法（240+ 次 API 调用）全景对比
node code/run-multi-benchmark.cjs
```

## 3. 目录结构
- `index.html`：自包含交互式汇报主页
- `schemas/`：`skill-creator.schema.json`（Skill 侧定稿契约）与 `tool-creator.schema.json`（工具侧对照契约）
- `results/`：已跑完落盘的真实 API 逐题输出日志（`multi-benchmark-results.json`、`finqa-live-llm-results.json`）与冻结测试集（`datasets/`）
- `code/`：Subagent 契约原型（`subagent-contract.cjs`）、评测主脚本、脱敏 `.env.example` 及零依赖核心存储模块（`code/lib/`）
