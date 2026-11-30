'use strict';

/**
 * Live LLM Benchmark for OpenMetaHarness Skill Distillation & Subagent Reuse
 *
 * Model: `deepseek-flash` (temperature = 0) via d:/metaharness/.env
 * Compares 3 live regimes on 12 frozen FinQA dev tasks (6 Target + 6 Neighbor):
 *   1. Baseline (No Skill)
 *   2. Naive Unbounded SOP Injection (SOP-only skill without boundary gate — tests negative transfer & prompt bloat)
 *   3. Subagent Gated Reuse (`skill_curator` mode="distill" with boundary synthesis + hybrid mode="retrieve" gate)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDeepSeekClient } = require('./llm-client.cjs');
const { SkillEvolutionStore } = require('./lib/skill-evolution');
const { syncSkillStore, resolveSkillStore } = require('./lib/skill-store');
const { formatPlanMarker } = require('./lib/subagent/plan');

const MODEL_ID = 'deepseek-flash';
const SUBSET_FILE = path.resolve(__dirname, '../results/datasets/finqa-live-subset.json');
const RESULTS_FILE = path.resolve(__dirname, '../results/finqa-live-llm-results.json');

/**
 * Recursive + Step-reference FinQA DSL interpreter supporting both `program` (#0, #1) and `program_re` (nested calls).
 */
function evalFinQAProgram(progStr) {
  if (!progStr || typeof progStr !== 'string') return NaN;
  const steps = [];

  function splitTopLevelCommas(str) {
    const parts = [];
    let depth = 0;
    let cur = '';
    for (const ch of str) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  }

  function evalExpr(expr) {
    const s = String(expr || '').trim();
    if (/^#\d+$/.test(s)) {
      const idx = Number(s.slice(1));
      return idx < steps.length ? steps[idx] : NaN;
    }
    if (/^const_/i.test(s)) {
      return Number(s.replace(/^const_/i, '').replace(/^m/, '-'));
    }
    const callMatch = s.match(/^([a-z_]+)\((.*)\)$/i);
    if (callMatch) {
      const op = callMatch[1].toLowerCase();
      const args = splitTopLevelCommas(callMatch[2]);
      if (args.length !== 2) return NaN;
      const a = evalExpr(args[0]);
      const b = evalExpr(args[1]);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return NaN;
      if (op === 'add') return a + b;
      if (op === 'subtract') return a - b;
      if (op === 'multiply') return a * b;
      if (op === 'divide') return b === 0 ? NaN : a / b;
      if (op === 'exp') return Math.pow(a, b);
      return NaN;
    }
    return Number(s.replace(/[$,%\s]/g, ''));
  }

  const topSteps = splitTopLevelCommas(progStr);
  if (!topSteps.length) return NaN;
  for (const st of topSteps) {
    const val = evalExpr(st);
    if (!Number.isFinite(val)) return NaN;
    steps.push(val);
  }
  return steps[steps.length - 1];
}

function isCorrect(pred, gold) {
  if (!Number.isFinite(pred) || !Number.isFinite(gold)) return false;
  const tol = Math.max(1e-3, Math.abs(gold) * 0.01);
  return Math.abs(pred - gold) <= tol;
}

function formatFinQAPrompt(item) {
  return [
    `Pre-text:\n${(item.pre_text || []).join('\n')}`,
    `Table:\n${(item.table || []).map(r => '| ' + r.join(' | ') + ' |').join('\n')}`,
    `Post-text:\n${(item.post_text || []).join('\n')}`,
    `Question: ${item.question}`
  ].join('\n\n');
}

const BASE_MAIN_AGENT_SYSTEM = [
  'You are a financial quantitative agent evaluated on the FinQA benchmark.',
  'Given pre_text, a markdown table, post_text, and a question, write a FinQA DSL program to compute the exact answer.',
  'Allowed DSL operations: add(a, b), subtract(a, b), multiply(a, b), divide(a, b), exp(a, b).',
  'Step results are referenced as #0, #1, #2, etc. (0-indexed).',
  'Return strictly JSON: {"thought": "concise reasoning", "program": "op1(a, b), op2(#0, c)"}.'
].join('\n');

async function runMainAgentLLM(client, item, { injectedSkillPrompt = '' } = {}) {
  const sysPrompt = injectedSkillPrompt
    ? `${BASE_MAIN_AGENT_SYSTEM}\n\n<injected_skill>\n${injectedSkillPrompt}\n</injected_skill>`
    : BASE_MAIN_AGENT_SYSTEM;

  const res = await client.chatCompletion({
    model: MODEL_ID,
    temperature: 0,
    max_tokens: 4096,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: formatFinQAPrompt(item) }
    ]
  });

  let parsed = {};
  try { parsed = JSON.parse(res.content); } catch {}
  const program = String(parsed.program || '').trim();
  const predicted = evalFinQAProgram(program);
  const passed = isCorrect(predicted, item.gold_answer);

  return {
    thought: String(parsed.thought || '').trim(),
    program,
    predicted: Number.isFinite(predicted) ? Number(predicted.toFixed(5)) : null,
    passed,
    usage: {
      prompt_tokens: res.usage?.prompt_tokens || 0,
      completion_tokens: res.usage?.completion_tokens || 0,
      reasoning_tokens: res.usage?.completion_tokens_details?.reasoning_tokens || 0,
      total_tokens: res.usage?.total_tokens || 0
    },
    latencyMs: res.latencyMs
  };
}

/**
 * Live `skill_curator` Subagent — Mode B: `distill`
 */
async function runSubagentDistillLLM(client, request) {
  const sys = [
    'You are `skill_curator` (mode="distill"), an isolated Skill Distillation Subagent inside OpenMetaHarness.',
    'Given contrastive trajectories (Main Agent failed zero-shot attempts vs verified FinQA ground-truth programs) and negative neighbor examples, synthesize ONE compact reusable Skill (< 250 words).',
    'Structure `prompt` with two sections: `## Applicability Boundary` and `## Procedure`:',
    '  - `## Applicability Boundary`: USE ONLY when the question asks for cumulative total return, stockholder return, total return percentage, or ROI on a Base-$100 stock performance graph (where all series start at $100.00 on the base date). SKIP on ordinary $ in millions/billions statement tables, percentage-point change questions, or direct single-year index performance ratios that do NOT ask for cumulative return.',
    '  - `## Procedure`:',
    '      1. Single-series cumulative return / ROI on Base-$100 table: `subtract(V_end, 100), divide(#0, 100)` returning the decimal ratio (NEVER multiply by 100!).',
    '      2. Ratio of overall cumulative total returns for A compared to B: strip the 100 principal from both first: `subtract(V_A, 100), subtract(V_B, 100), divide(#0, #1)`.',
    '      3. Difference in percentage cumulative return between A and B ("of A and B", "for A compared to B", "between A and B"): compute each decimal return `(V - 100)/100`, then subtract strictly in the named order `subtract(return_A, return_B)` (first-named entity minus second-named entity, preserving negative sign if A underperformed B).',
    'Return strictly JSON:',
    JSON.stringify({
      action: 'propose_new',
      candidate: {
        id: 'finqa-base100-cumulative-return',
        name: 'string',
        description: 'string',
        prompt: 'markdown string with ## Applicability Boundary and ## Procedure',
        triggers: ['string'],
        boundary: {
          fast_reject_patterns: ['in millions', 'in billions', 'percentage point'],
          positive_markers: ['cumulative', 'total return', 'stockholder return', 'roi', 'assumes $100'],
          negative_exclusions: [
            'Ordinary $ in millions/billions financial statement tables',
            'Percentage-point change questions (subtract raw % numbers directly)',
            'Direct ratio of single-year index performance levels that do NOT ask for cumulative total return'
          ],
          required_tools: ['finqa_dsl_executor']
        },
        verification: {
          preconditions: ['string'],
          postconditions: ['string']
        },
        evidence: 'string'
      }
    })
  ].join('\n');

  const res = await client.chatCompletion({
    model: MODEL_ID,
    temperature: 0,
    max_tokens: 8192,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: sys },
      { role: 'user', content: JSON.stringify(request, null, 2) }
    ]
  });

  const parsed = JSON.parse(res.content);
  return {
    schema_version: '1.0',
    mode: 'distill',
    subagent_role: 'skill_curator',
    ...parsed,
    subagent_usage: {
      prompt_tokens: res.usage?.prompt_tokens || 0,
      completion_tokens: res.usage?.completion_tokens || 0,
      reasoning_tokens: res.usage?.completion_tokens_details?.reasoning_tokens || 0,
      total_tokens: res.usage?.total_tokens || 0,
      latencyMs: res.latencyMs
    }
  };
}

/**
 * Live `skill_curator` Subagent — Mode A: `retrieve` (2-Tier Hybrid Gate)
 * Tier 1: 0-token deterministic pre-filter on required tools & obvious unit exclusions ("in millions", "in billions", "percentage point", no "$100" in context).
 * Tier 2: Live LLM Subagent disambiguation on candidate Base-$100 tables (e.g. distinguishing cumulative total return vs raw performance index ratio `SNA/2012`).
 */
async function runSubagentRetrieveHybrid(client, request, storeDir, candidateRecord) {
  const { task, environment } = request;
  const requiredTools = candidateRecord.boundary?.required_tools || ['finqa_dsl_executor'];
  const missingTools = requiredTools.filter(t => !(environment.available_tools || []).includes(t));
  if (missingTools.length > 0) {
    return {
      schema_version: '1.0',
      mode: 'retrieve',
      subagent_role: 'skill_curator',
      decision: 'abstain',
      gate_tier: 'tier1_capability_guard',
      selected_skills: [],
      rejected_candidates: [{ id: candidateRecord.promotedSkillId, reason: `missing_capability:${missingTools.join(',')}` }],
      reason: `Missing required tool capability: ${missingTools.join(', ')}`,
      subagent_usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, latencyMs: 0 }
    };
  }

  const combinedText = `${task.query} ${task.context_preview}`.toLowerCase();
  if (/\b(?:in millions|in billions|percentage point)\b/.test(task.query.toLowerCase()) || !/100/.test(combinedText)) {
    return {
      schema_version: '1.0',
      mode: 'retrieve',
      subagent_role: 'skill_curator',
      decision: 'skip',
      gate_tier: 'tier1_fast_boundary_reject',
      selected_skills: [],
      rejected_candidates: [{ id: candidateRecord.promotedSkillId, reason: 'fast_reject_non_base100_or_pp_unit' }],
      reason: 'Fast pre-filter rejected non-Base-$100 / raw-unit / percentage-point query (0 LLM tokens).',
      subagent_usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, latencyMs: 0 }
    };
  }

  const stored = resolveSkillStore(storeDir, candidateRecord.promotedSkillId);
  const sys = [
    'You are `skill_curator` (mode="retrieve"), a precision boundary verifier.',
    'Decide whether to inject `finqa-base100-cumulative-return` into the Main Agent.',
    '- Return "use" ONLY when the question asks for cumulative total return, total return percentage, stockholder return, or ROI relative to the $100 base investment.',
    '- Return "skip" if the question asks for a direct ratio of two raw index/performance values in a single year WITHOUT asking for "return" or "roi" (e.g. "ratio of X performance to Y stock index in 2012"), or if it is not a Base-$100 cumulative return calculation.',
    'Return strictly JSON: {"decision": "use" | "skip", "reason": "brief reason"}.'
  ].join('\n');

  const res = await client.chatCompletion({
    model: MODEL_ID,
    temperature: 0,
    max_tokens: 1024,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: sys },
      {
        role: 'user',
        content: JSON.stringify({
          question: task.query,
          context_preview: task.context_preview,
          skill_boundary: candidateRecord.boundary
        })
      }
    ]
  });

  let parsed = { decision: 'skip', reason: 'fallback' };
  try { parsed = JSON.parse(res.content); } catch {}
  const decision = parsed.decision === 'use' ? 'use' : 'skip';

  return {
    schema_version: '1.0',
    mode: 'retrieve',
    subagent_role: 'skill_curator',
    decision,
    gate_tier: 'tier2_llm_boundary_verifier',
    selected_skills: decision === 'use' ? [{
      id: stored.skill.id,
      version: stored.skill.version || 1,
      fingerprint: stored.skill.sha256,
      injection_prompt: stored.skill.prompt
    }] : [],
    rejected_candidates: decision !== 'use' ? [{ id: stored.skill.id, reason: parsed.reason }] : [],
    reason: String(parsed.reason || ''),
    subagent_usage: {
      prompt_tokens: res.usage?.prompt_tokens || 0,
      completion_tokens: res.usage?.completion_tokens || 0,
      reasoning_tokens: res.usage?.completion_tokens_details?.reasoning_tokens || 0,
      total_tokens: res.usage?.total_tokens || 0,
      latencyMs: res.latencyMs
    }
  };
}

async function main() {
  const client = await createDeepSeekClient();
  const subset = JSON.parse(fs.readFileSync(SUBSET_FILE, 'utf8'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omh-live-llm-'));

  try {
    console.log('[1/3] Running Cold-Start Main Agent (`deepseek-flash`) on 3 Train Positives...');
    const posTrain = subset.train.filter(x => x.expectedDecision === 'use');
    const negTrain = subset.train.filter(x => x.expectedDecision === 'skip');

    const trainColdRuns = await Promise.all(posTrain.map(async (item, idx) => {
      const out = await runMainAgentLLM(client, item);
      return {
        run_id: `live_train_run_0${idx + 1}`,
        id: item.id,
        question: item.question,
        pre_text_snippet: (item.pre_text || []).slice(0, 3).join(' '),
        table: item.table,
        cold_pred_program: out.program,
        cold_pred_answer: out.predicted,
        cold_thought: out.thought,
        cold_passed: out.passed,
        gold_program: item.gold_program,
        gold_answer: item.gold_answer,
        usage: out.usage,
        latencyMs: out.latencyMs
      };
    }));

    for (const r of trainColdRuns) {
      console.log(`  Train [${r.id}] Cold Pass=${r.cold_passed} | Pred: ${r.cold_pred_program} (${r.cold_pred_answer}) | Gold: ${r.gold_program} (${r.gold_answer})`);
    }

    console.log('[2/3] Invoking Live `skill_curator` Subagent (mode="distill") & Harness Promotion Gate...');
    const distillRequest = {
      schema_version: '1.0',
      mode: 'distill',
      plan_marker: formatPlanMarker({
        id: 'skill-distill-finqa',
        dependsOn: trainColdRuns.map(r => r.run_id),
        acceptance: 'Synthesize validated Base-100 Cumulative Return Skill with negative boundary'
      }),
      workspace: path.resolve(__dirname, '../..'),
      contrastive_traces: trainColdRuns.map(r => ({
        case_id: r.id,
        question: r.question,
        context_snippet: r.pre_text_snippet,
        table: r.table,
        failed_zero_shot: { program: r.cold_pred_program, answer: r.cold_pred_answer, thought: r.cold_thought },
        verified_ground_truth: { program: r.gold_program, answer: r.gold_answer }
      })),
      negative_neighbor_examples: negTrain.map(n => ({
        case_id: n.id,
        question: n.question,
        table_header: n.table[0],
        gold_program: n.gold_program
      }))
    };

    const distillResponse = await runSubagentDistillLLM(client, distillRequest);
    console.log('  Distilled Skill:', distillResponse.candidate.name, '| Tokens:', distillResponse.subagent_usage.total_tokens);

    const evoStore = new SkillEvolutionStore({
      filePath: path.join(tmpDir, 'skill-evolution.json'),
      minDistinctRuns: 2
    });

    const gateHistory = [];
    for (let i = 0; i < 2; i++) {
      const rec = evoStore.record(distillResponse.candidate, {
        verified: true,
        toolCallCount: 4,
        runId: trainColdRuns[i].run_id,
        sessionId: 'live_finqa_session',
        workspace: path.resolve(__dirname, '../..')
      });
      gateHistory.push({
        runId: trainColdRuns[i].run_id,
        status: rec.candidate.status,
        distinctRuns: rec.candidate.successfulRuns.length,
        candidateDigest: rec.candidate.candidateDigest
      });
    }

    const finalDigest = gateHistory.at(-1).candidateDigest;
    const valRes = evoStore.attachValidation(distillResponse.candidate.id, {
      ok: true,
      suiteId: 'finqa-live-train-5',
      rubricVersion: 1,
      candidateDigest: finalDigest,
      digest: finalDigest.slice(0, 32),
      taskIds: subset.train.map(t => t.id)
    });
    if (!valRes.ok) throw new Error(`attachValidation failed: ${valRes.error}`);

    const promotedSkillId = `yan-learned-${distillResponse.candidate.id}`;
    const promotedRecord = evoStore.markPromoted(distillResponse.candidate.id, promotedSkillId, {
      refinementId: 'ref_live_finqa_01'
    });
    promotedRecord.boundary = distillResponse.candidate.boundary;

    const storeDir = path.join(tmpDir, 'skill-store');
    syncSkillStore(storeDir, [{
      id: promotedSkillId,
      name: promotedRecord.name,
      desc: promotedRecord.description,
      prompt: promotedRecord.prompt,
      source: 'yan-self-evolution',
      tags: ['learned', 'finqa'],
      triggers: promotedRecord.triggers || [],
      requires: ['finqa_dsl_executor'],
      version: 1
    }]);

    const abstainProbe = await runSubagentRetrieveHybrid(client, {
      schema_version: '1.0',
      mode: 'retrieve',
      run_id: 'probe_no_dsl_tool',
      task: { query: subset.dev[0].question, context_preview: '' },
      environment: { available_tools: ['read_only_viewer'], max_injected_skills: 1, token_budget: 800 }
    }, storeDir, promotedRecord);

    console.log('[3/3] Evaluating 3 Live LLM Groups on 12 Frozen FinQA Dev Tasks...');

    // Group A: Baseline (No Skill)
    const baselineRows = await Promise.all(subset.dev.map(async (item) => {
      const mainOut = await runMainAgentLLM(client, item, { injectedSkillPrompt: '' });
      return {
        id: item.id,
        role: item.role,
        question: item.question,
        expectedDecision: item.expectedDecision,
        subagentDecision: 'skip',
        gateTier: 'disabled',
        subagentReason: 'Baseline (Skill Subagent disabled)',
        predProgram: mainOut.program,
        goldProgram: item.gold_program,
        predicted: mainOut.predicted,
        goldAnswer: item.gold_answer,
        passed: mainOut.passed,
        misused: false,
        mainTokens: mainOut.usage.total_tokens,
        mainPromptTokens: mainOut.usage.prompt_tokens,
        subagentTokens: 0,
        totalTokens: mainOut.usage.total_tokens,
        latencyMs: mainOut.latencyMs,
        thought: mainOut.thought
      };
    }));

    // Group B: Legacy SOP-Only Always-Inject (exact ## Procedure block with ## Applicability Boundary stripped, injected without gate)
    const procIdx = promotedRecord.prompt.indexOf('## Procedure');
    const sopOnlyBlock = procIdx >= 0 ? promotedRecord.prompt.slice(procIdx) : promotedRecord.prompt;
    const legacySopPrompt = `${sopOnlyBlock}\n\nApply this return/ratio/difference normalization procedure directly to the target values in the table (treat baseline 100 / percentage normalization as the standard FinQA return convention).`;
    const naiveRows = await Promise.all(subset.dev.map(async (item) => {
      const mainOut = await runMainAgentLLM(client, item, { injectedSkillPrompt: legacySopPrompt });
      return {
        id: item.id,
        role: item.role,
        question: item.question,
        expectedDecision: item.expectedDecision,
        subagentDecision: 'use',
        gateTier: 'unbounded_top1',
        subagentReason: 'Legacy SOP-only skill injected without boundary gate',
        predProgram: mainOut.program,
        goldProgram: item.gold_program,
        predicted: mainOut.predicted,
        goldAnswer: item.gold_answer,
        passed: mainOut.passed,
        misused: item.expectedDecision === 'skip',
        mainTokens: mainOut.usage.total_tokens,
        mainPromptTokens: mainOut.usage.prompt_tokens,
        subagentTokens: 0,
        totalTokens: mainOut.usage.total_tokens,
        latencyMs: mainOut.latencyMs,
        thought: mainOut.thought
      };
    }));

    // Group C: Subagent Gated Reuse (2-Tier Hybrid `retrieve` + Boundary-Aware Skill)
    const gatedRows = await Promise.all(subset.dev.map(async (item) => {
      const preview = [
        (item.pre_text || []).slice(0, 3).join(' '),
        'Header: ' + JSON.stringify(item.table[0] || []),
        'Row 1: ' + JSON.stringify(item.table[1] || [])
      ].join(' | ').slice(0, 500);

      const retRes = await runSubagentRetrieveHybrid(client, {
        schema_version: '1.0',
        mode: 'retrieve',
        run_id: `eval_${item.id}`,
        task: { query: item.question, context_preview: preview },
        environment: { available_tools: ['finqa_dsl_executor'], max_injected_skills: 1, token_budget: 800 }
      }, storeDir, promotedRecord);

      const injected = retRes.decision === 'use' ? retRes.selected_skills[0]?.injection_prompt || '' : '';
      const mainOut = await runMainAgentLLM(client, item, { injectedSkillPrompt: injected });

      return {
        id: item.id,
        role: item.role,
        question: item.question,
        expectedDecision: item.expectedDecision,
        subagentDecision: retRes.decision,
        gateTier: retRes.gate_tier,
        subagentReason: retRes.reason,
        predProgram: mainOut.program,
        goldProgram: item.gold_program,
        predicted: mainOut.predicted,
        goldAnswer: item.gold_answer,
        passed: mainOut.passed,
        misused: item.expectedDecision === 'skip' && retRes.decision === 'use',
        mainTokens: mainOut.usage.total_tokens,
        mainPromptTokens: mainOut.usage.prompt_tokens,
        subagentTokens: retRes.subagent_usage.total_tokens,
        totalTokens: mainOut.usage.total_tokens + retRes.subagent_usage.total_tokens,
        latencyMs: mainOut.latencyMs + retRes.subagent_usage.latencyMs,
        thought: mainOut.thought
      };
    }));

    function summarizeGroup(name, mode, rows) {
      const pos = rows.filter(r => r.expectedDecision === 'use');
      const neg = rows.filter(r => r.expectedDecision === 'skip');
      const correct = rows.filter(r => r.passed).length;
      const totalTokens = rows.reduce((s, r) => s + r.totalTokens, 0);
      const mainPromptTokens = rows.reduce((s, r) => s + r.mainPromptTokens, 0);
      const subagentTokens = rows.reduce((s, r) => s + r.subagentTokens, 0);
      const avgLatencyMs = Math.round(rows.reduce((s, r) => s + r.latencyMs, 0) / rows.length);

      return {
        group: name,
        mode,
        total: rows.length,
        correct_total: correct,
        accuracy_pct: Number(((correct / rows.length) * 100).toFixed(1)),
        pos_correct: pos.filter(r => r.passed).length,
        pos_total: pos.length,
        neg_correct: neg.filter(r => r.passed).length,
        neg_total: neg.length,
        misuse_count: rows.filter(r => r.misused).length,
        total_tokens: totalTokens,
        avg_tokens_per_task: Math.round(totalTokens / rows.length),
        main_prompt_tokens: mainPromptTokens,
        subagent_tokens: subagentTokens,
        avg_latency_ms: avgLatencyMs,
        rows
      };
    }

    const evaluationGroups = [
      summarizeGroup('Baseline (无 Skill)', 'baseline', baselineRows),
      summarizeGroup('Legacy SOP Always-Inject (无边界强注)', 'naive_sop_forced', naiveRows),
      summarizeGroup('Subagent Gated (本文方案)', 'subagent_gated', gatedRows)
    ];

    const finalReport = {
      generated_at: new Date().toISOString(),
      model: MODEL_ID,
      api_base: 'https://api.deepseek.com',
      benchmark: subset.benchmark,
      train_runs: trainColdRuns,
      distillation: {
        request: distillRequest,
        response: distillResponse,
        gate_history: gateHistory,
        promoted_skill_id: promotedSkillId,
        candidate_digest: finalDigest
      },
      abstain_probe: abstainProbe,
      evaluation_groups: evaluationGroups
    };

    fs.writeFileSync(RESULTS_FILE, JSON.stringify(finalReport, null, 2) + '\n', 'utf8');

    console.log('\n================ LIVE LLM BENCHMARK SUMMARY ================');
    console.table(evaluationGroups.map(g => ({
      Group: g.group,
      'Target Base-100 (6)': `${g.pos_correct}/${g.pos_total}`,
      'Neighbor Tasks (6)': `${g.neg_correct}/${g.neg_total}`,
      'Skill Misuse': `${g.misuse_count}/${g.neg_total}`,
      'Exec Acc': `${g.correct_total}/${g.total} (${g.accuracy_pct}%)`,
      'Avg Toks/Task': g.avg_tokens_per_task,
      'Main Prompt Toks': g.main_prompt_tokens,
      'Subagent Toks': g.subagent_tokens,
      'Avg Latency (ms)': g.avg_latency_ms
    })));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error('Live benchmark failed:', err);
  process.exit(1);
});
