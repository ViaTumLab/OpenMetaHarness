# FinQA Skill 自动沉淀与 Subagent 复用闭环实验

本目录包含离线确定性契约验证与接入 `.env` (`deepseek-flash`, `temperature=0`) 的**全链路真实 LLM 对照评测**，直接复用仓库核心模块 [`lib/skill-evolution.js`](../../lib/skill-evolution.js) 与 [`lib/skill-store.js`](../../lib/skill-store.js)。

## 核心脚本与产物

- `llm-client.cjs`：读取根目录 `.env` (`URL` / `KEY`) 的轻量客户端（含重试与 60s 超时保护，不落盘任何密钥）。
- `run-live-llm-benchmark.cjs`：**真实 LLM 端到端评测主入口**（3 条训练正例零样本失败采样 → `skill_curator` Subagent 在线蒸馏 → `observing -> ready -> validated -> promoted` 晋升 → 12 题三组并发对照）。
- `live-llm-results.json`：真实 API 返回的完整逐题 DSL、思维链摘要、Prompt/Completion/Reasoning Tokens 与耗时原始记录。
- `subagent-contract.cjs` / `run-demo.cjs`：主 Agent ↔ `skill_curator` Subagent 接口契约定义与无网络确定性快速冒烟脚本。
- `report.html`：单文件零外部依赖汇报页（已写入最新真实 `deepseek-flash` 对比数据）。

## 复现命令

```bash
# 运行真实 LLM 全链路蒸馏与三组对照（读取根目录 .env）
node experiments/finqa-skill-subagent/run-live-llm-benchmark.cjs
```
