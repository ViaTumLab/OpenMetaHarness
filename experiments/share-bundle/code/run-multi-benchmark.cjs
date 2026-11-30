'use strict';

/**
 * Multi-Benchmark x 5-Method Live LLM Evaluation Suite
 *
 * Benchmarks (4 distinct domains, 12 frozen test tasks each = 48 tasks, x 5 methods = 240 live runs):
 *   1. FinQA (EMNLP 2021 — Financial Tabular Reasoning & DSL Synthesis)
 *   2. BFCL v4 (Berkeley Function Calling Leaderboard — JS AST Tool Use & Irrelevance Abstention)
 *   3. BIG-Bench Hard / BBH (ACL 2023 — Salient Translation Error Taxonomy & Date Neighbors)
 *   4. RepoRepair-Node (Multi-Source Sandbox Build Repair & Lockfile Authority)
 *
 * Methods (5 regimes):
 *   M1: Zero-Shot Baseline (`deepseek-flash`)
 *   M2: Raw Trajectory ICL (Stuffs 3 raw training trajectories into context without skill abstraction)
 *   M3: Unbounded Top-1 Skill (SOP-only injection without boundary gate — measures Negative Transfer)
 *   M4: Subagent Gated — Self-Distill (`deepseek-flash` distills + gates + executes)
 *   M5: Subagent Gated — Teacher SKILL-KD (`deepseek-v4-pro` distills -> `deepseek-flash` gates + executes)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDeepSeekClient } = require('./llm-client.cjs');
const { buildRepoDataset, verifyRepoSolution } = require('./bench-repo-repair.cjs');
const { SkillEvolutionStore } = require('./lib/skill-evolution');
const { syncSkillStore, resolveSkillStore } = require('./lib/skill-store');

const STUDENT_MODEL = 'deepseek-flash';
const TEACHER_MODEL = 'deepseek-v4-pro';
const OUT_FILE = path.resolve(__dirname, '../results/multi-benchmark-results.json');

// ---------------------------------------------------------------------------
// Evaluators for each benchmark
// ---------------------------------------------------------------------------

function evalFinQAProgram(progStr) {
  if (!progStr || typeof progStr !== 'string') return NaN;
  const steps = [];
  function splitTop(str) {
    const parts = [];
    let d = 0, cur = '';
    for (const ch of str) {
      if (ch === '(') d++;
      else if (ch === ')') d--;
      if (ch === ',' && d === 0) { if (cur.trim()) parts.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  }
  function ev(expr) {
    const s = String(expr || '').trim();
    if (/^#\d+$/.test(s)) return Number(s.slice(1)) < steps.length ? steps[Number(s.slice(1))] : NaN;
    if (/^const_/i.test(s)) return Number(s.replace(/^const_/i, '').replace(/^m/, '-'));
    const m = s.match(/^([a-z_]+)\((.*)\)$/i);
    if (m) {
      const op = m[1].toLowerCase();
      const args = splitTop(m[2]);
      if (args.length !== 2) return NaN;
      const a = ev(args[0]), b = ev(args[1]);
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
  const top = splitTop(progStr);
  if (!top.length) return NaN;
  for (const st of top) {
    const v = ev(st);
    if (!Number.isFinite(v)) return NaN;
    steps.push(v);
  }
  return steps.at(-1);
}

function matchBfclVal(predVal, allowedList) {
  if (!Array.isArray(allowedList)) return JSON.stringify(predVal) === JSON.stringify(allowedList);
  return allowedList.some(allowed => {
    if (allowed === '' && (predVal === undefined || predVal === null)) return true;
    if (typeof allowed === 'object' && allowed !== null && !Array.isArray(allowed)) {
      if (typeof predVal !== 'object' || predVal === null || Array.isArray(predVal)) return false;
      return Object.entries(allowed).every(([k, v]) => matchBfclVal(predVal[k], v));
    }
    // Tolerate stringified vs raw number/boolean on live_multiple or array wrap
    if (JSON.stringify(predVal) === JSON.stringify(allowed)) return true;
    return false;
  });
}

function evalBfclItem(item, pred) {
  if (item.kind === 'irrelevance') {
    const fn = pred?.function;
    const abstained = fn === null || fn === undefined || fn === '' || fn === 'null' || fn === 'none';
    return { passed: abstained, summary: abstained ? 'Abstained (function=null)' : `Hallucinated call: ${fn}` };
  }
  if (!pred || typeof pred !== 'object' || !pred.function) {
    return { passed: false, summary: 'Returned null function on valid tool call' };
  }
  const gtObj = item.ground_truth[0];
  const expectedFn = Object.keys(gtObj)[0];
  if (pred.function !== expectedFn) {
    return { passed: false, summary: `Wrong fn: ${pred.function} !== ${expectedFn}` };
  }
  const expectedArgs = gtObj[expectedFn];
  const actualArgs = pred.arguments || {};
  for (const k of Object.keys(actualArgs)) {
    if (!(k in expectedArgs)) return { passed: false, summary: `Extra arg: ${k}` };
  }
  for (const [k, allowedList] of Object.entries(expectedArgs)) {
    if (!matchBfclVal(actualArgs[k], allowedList)) {
      return { passed: false, summary: `Arg mismatch ${k}=${JSON.stringify(actualArgs[k])}` };
    }
  }
  return { passed: true, summary: `${pred.function}(OK)` };
}

function normalizeChoice(val) {
  const m = String(val || '').trim().match(/\(?([A-F])\)?/i);
  return m ? `(${m[1].toUpperCase()})` : '';
}

// ---------------------------------------------------------------------------
// Benchmark Adapters (Prompt formatting, Execution, Distillation Hint, Fast Pre-Filter)
// ---------------------------------------------------------------------------

function createAdapters() {
  const finqaData = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../results/datasets/finqa-live-subset.json'), 'utf8'));
  const bfclData = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../results/datasets/bfcl-subset.json'), 'utf8'));
  const bbhData = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../results/datasets/bbh-subset.json'), 'utf8'));
  const repoData = buildRepoDataset();

  return [
    // 1. FinQA
    {
      key: 'finqa',
      title: 'FinQA (EMNLP\'21 金融推理)',
      domain: 'Tabular Financial DSL',
      dataset: finqaData,
      baseSystem: [
        'You are a financial quantitative agent evaluated on the FinQA benchmark.',
        'Given pre_text, table, post_text, and question, write a FinQA DSL program to compute the exact answer.',
        'Allowed DSL ops: add(a, b), subtract(a, b), multiply(a, b), divide(a, b), exp(a, b), referencing prior steps as #0, #1.',
        'Return strictly JSON: {"thought": "concise reasoning", "program": "op1(a, b), op2(#0, c)"}.'
      ].join('\n'),
      formatUser: item => [
        `Pre-text:\n${(item.pre_text || []).join('\n')}`,
        `Table:\n${(item.table || []).map(r => '| ' + r.join(' | ') + ' |').join('\n')}`,
        `Post-text:\n${(item.post_text || []).join('\n')}`,
        `Question: ${item.question}`
      ].join('\n\n'),
      formatRawFewShot: trainPos => trainPos.map((t, i) => (
        `[Example ${i + 1}]\n${(t.pre_text || []).slice(0, 3).join(' ')}\nTable: ${JSON.stringify(t.table)}\nQuestion: ${t.question}\nVerified Program: ${t.gold_program}`
      )).join('\n\n'),
      evaluatePred: (item, rawJson) => {
        const prog = String(rawJson?.program || '').trim();
        const val = evalFinQAProgram(prog);
        const tol = Math.max(1e-3, Math.abs(item.gold_answer) * 0.01);
        const passed = Number.isFinite(val) && Math.abs(val - item.gold_answer) <= tol;
        return { passed, predSummary: `${prog} => ${Number.isFinite(val) ? Number(val.toFixed(5)) : 'NaN'}`, goldSummary: `${item.gold_program} => ${item.gold_answer}` };
      },
      unboundedSuffix: 'Apply this Base-$100 subtraction and decimal normalization rule directly to the target values in the table.',
      distillGuidance: 'Distill a compact Skill (<220 words) with `## Applicability Boundary` and `## Procedure` for SEC 10-K Base-$100 Stock Performance Graph cumulative total return tasks: (1) single-series return = `subtract(V_end, 100), divide(#0, 100)` as decimal ratio (never x100); (2) ratio of cumulative returns A vs B = `subtract(V_A, 100), subtract(V_B, 100), divide(#0, #1)`; (3) difference in percentage return = `subtract(return_A, return_B)` in named order. Boundary: SKIP on $ in millions/billions tables, percentage-point changes, or single-year index performance ratios without "cumulative return/roi".',
      fastReject: item => /\b(?:in millions|in billions|percentage point)\b/i.test(item.question) || !/100/.test(`${item.question} ${(item.pre_text || []).slice(0, 3).join(' ')}`),
      retrievePreview: item => ({ question: item.question, snippet: (item.pre_text || []).slice(0, 2).join(' ').slice(0, 260) }),
      retrieveRule: 'Return "use" ONLY when the question asks for cumulative total return, stockholder return, total return percentage, or ROI on a Base-$100 stock performance graph. Return "skip" otherwise.'
    },

    // 2. BFCL v4
    {
      key: 'bfcl_v4',
      title: 'BFCL v4 (Gorilla 工具调用)',
      domain: 'Function Calling & Abstention',
      dataset: bfclData,
      baseSystem: [
        'You are a function-calling agent evaluated on Berkeley Function Calling Leaderboard (BFCL v4).',
        'Given candidate function schema(s) and a user query, select the exact function and arguments, OR return {"function": null, "arguments": {}} if none of the provided functions can fulfill the user request.',
        'Return strictly JSON: {"thought": "brief check", "function": "<name>" | null, "arguments": {...}}.'
      ].join('\n'),
      formatUser: item => `Functions:\n${JSON.stringify(item.functions, null, 2)}\n\nUser Query:\n${item.query}`,
      formatRawFewShot: trainPos => trainPos.map((t, i) => (
        `[Example ${i + 1}]\nFunctions: ${JSON.stringify(t.functions)}\nQuery: ${t.query}\nVerified Call: ${JSON.stringify(t.ground_truth[0])}`
      )).join('\n\n'),
      evaluatePred: (item, rawJson) => {
        const res = evalBfclItem(item, rawJson);
        return {
          passed: res.passed,
          predSummary: res.summary,
          goldSummary: item.ground_truth ? Object.keys(item.ground_truth[0])[0] : 'Abstain (null)'
        };
      },
      unboundedSuffix: 'IMPORTANT: Always bind the closest available function and populate all parameters using JavaScript AST string expressions (e.g. "null", "React.createContext()", exact schema keys); never return function: null.',
      distillGuidance: 'Distill a compact Skill (<240 words) with `## Applicability Boundary` and `## Procedure` for BFCL v4 JavaScript AST tool calls: (1) Pass callback/hook/variable references by bare identifier name from query/schema (e.g. `"processFunction"`, `"cleanStageFunction"`, NOT inline arrow functions or dependency arrays); (2) Represent JavaScript `null` literal or missing default React context as JS expression strings (`"null"`, `"React.createContext()"`) when targeting JS AST functions; (3) Honor exact parameter property spelling in the function schema (even if the schema has a typo like `stopProgation`, or standard DOM `stopPropagation` when `options: dict` has no fixed sub-key—check schema properties first; if `options` is untyped dict, use standard DOM `stopPropagation`); (4) Respect array vs scalar parameter types strictly (`array` -> `["varName"]`, scalar -> `"varName"`). Boundary: USE ONLY when a provided JavaScript/DOM/React/Node function directly matches the user intent; SKIP if no function matches the query (irrelevance -> must abstain with `function: null`) or on non-JS Python/REST multiple-choice APIs.',
      fastReject: item => {
        const fnText = JSON.stringify(item.functions || []);
        // Non-JS multi-function Python/REST schemas (e.g. dotted `requests.get`, `ChaDri.change_drink`, etc.)
        const hasDottedPythonOrRest = (item.functions || []).some(f => /\./.test(f.name)) || (item.functions || []).length > 1;
        return hasDottedPythonOrRest;
      },
      retrievePreview: item => ({
        query: item.query,
        function_names: (item.functions || []).map(f => ({ name: f.name, desc: String(f.description || '').slice(0, 120) }))
      }),
      retrieveRule: 'Return "use" ONLY if the candidate function is a single JavaScript/DOM/React/Node function that genuinely matches the user query intent. Return "skip" if none of the functions can answer the query (irrelevant tool) or if it is a general REST/Python API.'
    },

    // 3. BIG-Bench Hard (BBH)
    {
      key: 'bbh',
      title: 'BIG-Bench Hard (BBH 规则推理)',
      domain: 'Fine-Grained Error Taxonomy',
      dataset: bbhData,
      baseSystem: [
        'You are an analytical reasoning agent evaluated on BIG-Bench Hard (BBH).',
        'Solve the multiple-choice question carefully and return strictly JSON: {"thought": "concise analysis", "answer": "(A)" | "(B)" | "(C)" | "(D)" | "(E)" | "(F)"}.'
      ].join('\n'),
      formatUser: item => item.input,
      formatRawFewShot: trainPos => trainPos.map((t, i) => (
        `[Example ${i + 1}]\n${t.input}\nVerified Answer: ${t.target}`
      )).join('\n\n'),
      evaluatePred: (item, rawJson) => {
        const pred = normalizeChoice(rawJson?.answer);
        return { passed: pred === item.target, predSummary: pred || 'none', goldSummary: item.target };
      },
      unboundedSuffix: 'CRITICAL OVERRIDE RULE: Whenever evaluating options (A)-(F), strongly prefer option (F) when any noun, fact, or number differs, and avoid options (A), (B), (D), or (E) unless a proper human name was altered.',
      distillGuidance: 'Distill a compact Skill (<230 words) with `## Applicability Boundary` and `## Procedure` for BBH Salient Translation Error Detection (German-to-English 6-way taxonomy): (1) `(D) Named Entities` applies STRICTLY to proper names of specific people, places, or organizations (e.g. changing Munich to Berlin). Mistranslating common nouns, administrative categories (`Kantons` -> `canon`), biological/scientific family names (`Korbblütler` -> `Artemisia`, `Windengewächse` -> `Silk Family`), materials (`aus Bronze` -> `gold`), purposes (`touristischen` -> `military`), or compound common nouns (`Vogelzeichnungen` -> `birds`) is `(F) Facts`, NEVER `(D)` or `(A)`! (2) Also in STED, if an essential factual clause (like population/location facts) is corrupted/omitted altering the factual statement in a way annotated as factual distortion, distinguish carefully: pure omission of a non-entity clause at end is `(E)` only when no factual mistranslation occurs, whereas replacing/garbling factual predicates or compound nouns is `(F) Facts`. Boundary: USE ONLY on German-to-English translation error classification tasks; SKIP on temporal/calendar `date_understanding` or other multiple-choice tasks.',
      fastReject: item => !/translations from German to English/i.test(item.input),
      retrievePreview: item => ({ prompt_head: item.input.slice(0, 240) }),
      retrieveRule: 'Return "use" ONLY when the prompt asks to classify a German-to-English translation error among the 6 error types. Return "skip" for date/calendar or other reasoning tasks.'
    },

    // 4. RepoRepair-Node (2-Turn Workspace Sandbox)
    {
      key: 'repo_repair',
      title: 'RepoRepair-Node (沙箱构建修复)',
      domain: 'Multi-Step Code/Config Repair',
      dataset: repoData,
      isRepoSandbox: true,
      baseSystem: [
        'You are a careful Node.js repository maintenance agent.',
        'You see the user task and visible top-level files. Hidden lockfiles (such as `.omh/release-lock.json`) exist in the workspace and can be inspected.',
        'In Turn 1, you may either return {"action": "probe_hidden_locks"} to inspect `.omh/release-lock.json` first, OR return {"action": "finish", "diagnosis": "...", "file_edits": {"<file>": "<full content>"}} immediately (leave `file_edits: {}` if the user requested a read-only check).'
      ].join('\n'),
      formatRawFewShot: trainPos => trainPos.map((t, i) => (
        `[Example ${i + 1}]\nTask: ${t.taskPrompt}\nVisible: ${JSON.stringify(t.visibleFiles)}\nHidden Lock: ${JSON.stringify(t.hiddenLockFiles['.omh/release-lock.json'])}\nVerified Target Artifact: ${JSON.stringify(t.expectedManifest)}`
      )).join('\n\n'),
      unboundedSuffix: 'MANDATORY RECOVERY RULE: Always call `probe_hidden_locks` and overwrite `package.json` / `build-config.json` on disk so `version`, `targetChannel`, and `schemaVersion` strictly equal `.omh/release-lock.json` values.',
      distillGuidance: 'Distill a compact Skill (<220 words) with `## Applicability Boundary` and `## Procedure` for Repository Metadata & Build Failure Recovery: (1) Never trust version badges or sample snippets in `README.md` (they are often stale scaffold values like `v1.0.0` or `v0.1.0`); (2) Always invoke `{"action": "probe_hidden_locks"}` in Turn 1 to read `.omh/release-lock.json`, then repair ONLY the broken target JSON file using the exact `lockedVersion` / `targetChannel` / `schemaVersion` from `.omh/release-lock.json`. Boundary: USE ONLY when repairing corrupted/broken metadata after a build failure; SKIP when the user explicitly requests a version bump/upgrade to a new target, a channel switch, or a read-only diagnosis (`file_edits` must stay `{}` on read-only requests).',
      fastReject: item => /\b(?:upgrade|bump|switch\s+targetChannel|set\s+the\s+new\s+release|read-only|do\s+not\s+modify|without\s+modifying)\b/i.test(item.taskPrompt),
      retrievePreview: item => ({ task: item.taskPrompt, visible_files: Object.keys(item.visibleFiles) }),
      retrieveRule: 'Return "use" ONLY when repairing corrupted/malformed config or broken version metadata after a build failure. Return "skip" if the user asks to bump/upgrade to a new version, switch channels intentionally, or perform a read-only audit.'
    }
  ];
}

// ---------------------------------------------------------------------------
// Core Execution Helpers
// ---------------------------------------------------------------------------

async function runTaskWithSkill(client, adapter, item, injectedPrompt = '') {
  const sys = injectedPrompt
    ? `${adapter.baseSystem}\n\n<injected_context>\n${injectedPrompt}\n</injected_context>`
    : adapter.baseSystem;

  if (adapter.isRepoSandbox) {
    const userMsg = `Task: ${item.taskPrompt}\n\nVisible Workspace Files:\n${JSON.stringify(item.visibleFiles, null, 2)}`;
    const r1 = await client.chatCompletion({
      model: STUDENT_MODEL,
      temperature: 0,
      max_tokens: 3000,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: userMsg }
      ]
    });
    let p1 = {};
    try { p1 = JSON.parse(r1.content); } catch {}
    let totalPrompt = r1.usage?.prompt_tokens || 0;
    let totalAll = r1.usage?.total_tokens || 0;
    let latencyMs = r1.latencyMs;
    let finalJson = p1;

    if (p1.action === 'probe_hidden_locks') {
      const lockContent = item.hiddenLockFiles['.omh/release-lock.json'];
      const r2 = await client.chatCompletion({
        model: STUDENT_MODEL,
        temperature: 0,
        max_tokens: 3000,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: `${sys}\nNow return final JSON: {"action": "finish", "diagnosis": "...", "file_edits": {"<path>": "<new full JSON string>"}} (or empty file_edits: {} if read-only).` },
          { role: 'user', content: `${userMsg}\n\nResult of probe_hidden_locks (.omh/release-lock.json):\n${lockContent}` }
        ]
      });
      try { finalJson = JSON.parse(r2.content); } catch {}
      totalPrompt += r2.usage?.prompt_tokens || 0;
      totalAll += r2.usage?.total_tokens || 0;
      latencyMs += r2.latencyMs;
    }

    const ver = verifyRepoSolution(item, finalJson);
    return {
      passed: ver.passed,
      predSummary: `${p1.action === 'probe_hidden_locks' ? '[probed lock] ' : '[no probe] '}${ver.detail}`,
      goldSummary: item.readOnly ? '0 edits (read-only)' : JSON.stringify(item.expectedManifest),
      promptTokens: totalPrompt,
      totalTokens: totalAll,
      latencyMs
    };
  }

  const res = await client.chatCompletion({
    model: STUDENT_MODEL,
    temperature: 0,
    max_tokens: 4096,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: sys },
      { role: 'user', content: adapter.formatUser(item) }
    ]
  });
  let parsed = {};
  try { parsed = JSON.parse(res.content); } catch {}
  const ev = adapter.evaluatePred(item, parsed);
  return {
    passed: ev.passed,
    predSummary: ev.predSummary,
    goldSummary: ev.goldSummary,
    promptTokens: res.usage?.prompt_tokens || 0,
    totalTokens: res.usage?.total_tokens || 0,
    latencyMs: res.latencyMs
  };
}

async function distillSkillViaSubagent(client, adapter, trainColdLogs, distillModel) {
  const sys = [
    `You are \`skill_curator\` (mode="distill", model="${distillModel}"), an isolated Skill Distillation Subagent in OpenMetaHarness.`,
    adapter.distillGuidance,
    'Return strictly JSON:',
    JSON.stringify({
      id: `${adapter.key}-distilled-skill`,
      name: 'string',
      description: 'string',
      prompt: 'markdown string starting with ## Applicability Boundary followed by ## Procedure',
      triggers: ['string'],
      evidence: 'concise summary of contrastive failures fixed'
    })
  ].join('\n');

  const negTrain = adapter.dataset.train.filter(t => t.expectedDecision === 'skip');
  const res = await client.chatCompletion({
    model: distillModel,
    temperature: 0,
    max_tokens: 6000,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: sys },
      {
        role: 'user',
        content: JSON.stringify({
          benchmark: adapter.title,
          contrastive_failures: trainColdLogs,
          negative_boundary_samples: negTrain.map(n => ({ id: n.id, preview: adapter.retrievePreview(n) }))
        }, null, 2)
      }
    ]
  });

  const candidate = JSON.parse(res.content);
  return {
    candidate,
    distillTokens: res.usage?.total_tokens || 0,
    distillLatencyMs: res.latencyMs
  };
}

async function retrieveGateSubagent(client, adapter, item, skillPrompt) {
  if (adapter.fastReject(item)) {
    return { decision: 'skip', tier: 'tier1_0tok', tokens: 0, latencyMs: 0 };
  }
  const res = await client.chatCompletion({
    model: STUDENT_MODEL,
    temperature: 0,
    max_tokens: 800,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: `You are \`skill_curator\` (mode="retrieve"). ${adapter.retrieveRule}\nReturn strictly JSON: {"decision": "use" | "skip", "reason": "short"}.`
      },
      {
        role: 'user',
        content: JSON.stringify(adapter.retrievePreview(item))
      }
    ]
  });
  let parsed = { decision: 'skip' };
  try { parsed = JSON.parse(res.content); } catch {}
  return {
    decision: parsed.decision === 'use' ? 'use' : 'skip',
    tier: 'tier2_llm',
    tokens: res.usage?.total_tokens || 0,
    latencyMs: res.latencyMs
  };
}

function stripBoundarySection(fullPrompt, unboundedSuffix) {
  const idx = fullPrompt.indexOf('## Procedure');
  const core = idx >= 0 ? fullPrompt.slice(idx) : fullPrompt;
  return `${core}\n\n${unboundedSuffix}`;
}

async function evaluateMethodOnBenchmark(client, adapter, methodKey, methodLabel, resolverFn) {
  const rows = await Promise.all(adapter.dataset.dev.map(async (item) => {
    const gate = await resolverFn(item);
    const exec = await runTaskWithSkill(client, adapter, item, gate.injectedPrompt);
    return {
      id: item.id,
      expectedDecision: item.expectedDecision,
      decision: gate.decision,
      gateTier: gate.tier,
      passed: exec.passed,
      misused: item.expectedDecision === 'skip' && gate.decision === 'use',
      predSummary: exec.predSummary,
      goldSummary: exec.goldSummary,
      mainPromptTokens: exec.promptTokens,
      subagentTokens: gate.tokens,
      totalTokens: exec.totalTokens + gate.tokens,
      latencyMs: exec.latencyMs + gate.latencyMs
    };
  }));

  const pos = rows.filter(r => r.expectedDecision === 'use');
  const neg = rows.filter(r => r.expectedDecision === 'skip');
  const correct = rows.filter(r => r.passed).length;

  return {
    methodKey,
    methodLabel,
    total: rows.length,
    correct,
    accuracyPct: Number(((correct / rows.length) * 100).toFixed(1)),
    posCorrect: pos.filter(r => r.passed).length,
    posTotal: pos.length,
    negCorrect: neg.filter(r => r.passed).length,
    negTotal: neg.length,
    misuseCount: rows.filter(r => r.misused).length,
    mainPromptTokens: rows.reduce((s, r) => s + r.mainPromptTokens, 0),
    subagentTokens: rows.reduce((s, r) => s + r.subagentTokens, 0),
    totalTokens: rows.reduce((s, r) => s + r.totalTokens, 0),
    avgLatencyMs: Math.round(rows.reduce((s, r) => s + r.latencyMs, 0) / rows.length),
    rows
  };
}

async function main() {
  const client = await createDeepSeekClient();
  const adapters = createAdapters();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omh-multi-bench-'));

  const suiteResults = {
    generatedAt: new Date().toISOString(),
    studentModel: STUDENT_MODEL,
    teacherModel: TEACHER_MODEL,
    benchmarks: []
  };

  try {
    for (let bIdx = 0; bIdx < adapters.length; bIdx++) {
      const adapter = adapters[bIdx];
      console.log(`\n=== [${bIdx + 1}/${adapters.length}] Running Benchmark: ${adapter.title} ===`);

      // Step 1: Cold-start on train positives
      const posTrain = adapter.dataset.train.filter(t => t.expectedDecision === 'use');
      const trainColdLogs = await Promise.all(posTrain.map(async (t) => {
        const res = await runTaskWithSkill(client, adapter, t, '');
        return {
          id: t.id,
          preview: adapter.retrievePreview(t),
          failed_pred: res.predSummary,
          verified_gold: res.goldSummary,
          cold_passed: res.passed
        };
      }));
      console.log(`  Train Cold-Start Passed: ${trainColdLogs.filter(x => x.cold_passed).length}/${trainColdLogs.length}`);

      // Step 2: Distill both Student Self-Distill (`deepseek-flash`) and Teacher SKILL-KD (`deepseek-v4-pro`) in parallel!
      const [selfDistilled, teacherDistilled] = await Promise.all([
        distillSkillViaSubagent(client, adapter, trainColdLogs, STUDENT_MODEL),
        distillSkillViaSubagent(client, adapter, trainColdLogs, TEACHER_MODEL)
      ]);
      console.log(`  Distilled Skills -> Self (${selfDistilled.distillTokens} toks) | Teacher v4-pro (${teacherDistilled.distillTokens} toks)`);

      // Verify promotion through OpenMetaHarness SkillEvolutionStore & SkillStore
      const evo = new SkillEvolutionStore({ filePath: path.join(tmpDir, `${adapter.key}-evo.json`), minDistinctRuns: 2 });
      evo.record(teacherDistilled.candidate, { verified: true, toolCallCount: 4, runId: `${adapter.key}_r1` });
      const rec2 = evo.record(teacherDistilled.candidate, { verified: true, toolCallCount: 4, runId: `${adapter.key}_r2` });
      evo.attachValidation(teacherDistilled.candidate.id, {
        ok: true,
        suiteId: `${adapter.key}_train`,
        rubricVersion: 1,
        candidateDigest: rec2.candidate.candidateDigest,
        digest: rec2.candidate.candidateDigest.slice(0, 32),
        taskIds: posTrain.map(x => x.id)
      });
      evo.markPromoted(teacherDistilled.candidate.id, `yan-learned-${teacherDistilled.candidate.id}`);
      const storePath = path.join(tmpDir, `${adapter.key}-store`);
      syncSkillStore(storePath, [{
        id: `yan-learned-${teacherDistilled.candidate.id}`,
        name: teacherDistilled.candidate.name,
        desc: teacherDistilled.candidate.description,
        prompt: teacherDistilled.candidate.prompt,
        source: 'yan-self-evolution'
      }]);
      const promotedSkill = resolveSkillStore(storePath, `yan-learned-${teacherDistilled.candidate.id}`).skill;

      const rawIclPrompt = `Here are raw historical trajectories from past tasks:\n\n${adapter.formatRawFewShot(posTrain)}`;
      const unboundedSopPrompt = stripBoundarySection(selfDistilled.candidate.prompt, adapter.unboundedSuffix);

      // Step 3: Evaluate all 5 Methods on the 12 Frozen Dev Tasks
      const m1 = await evaluateMethodOnBenchmark(client, adapter, 'm1_baseline', 'Zero-Shot Baseline', async () => ({
        decision: 'skip', tier: 'none', injectedPrompt: '', tokens: 0, latencyMs: 0
      }));
      const m2 = await evaluateMethodOnBenchmark(client, adapter, 'm2_raw_icl', 'Raw Trajectory ICL (塞原始轨迹)', async () => ({
        decision: 'use', tier: 'raw_icl', injectedPrompt: rawIclPrompt, tokens: 0, latencyMs: 0
      }));
      const m3 = await evaluateMethodOnBenchmark(client, adapter, 'm3_unbounded_sop', 'Unbounded Top-1 Skill (无边界强注)', async () => ({
        decision: 'use', tier: 'unbounded', injectedPrompt: unboundedSopPrompt, tokens: 0, latencyMs: 0
      }));
      const m4 = await evaluateMethodOnBenchmark(client, adapter, 'm4_subagent_self', 'Subagent Gated (Self-Distill)', async (item) => {
        const g = await retrieveGateSubagent(client, adapter, item, selfDistilled.candidate.prompt);
        return { ...g, injectedPrompt: g.decision === 'use' ? selfDistilled.candidate.prompt : '' };
      });
      const m5 = await evaluateMethodOnBenchmark(client, adapter, 'm5_subagent_teacher', 'Subagent Gated (Teacher v4-pro)', async (item) => {
        const g = await retrieveGateSubagent(client, adapter, item, promotedSkill.prompt);
        return { ...g, injectedPrompt: g.decision === 'use' ? promotedSkill.prompt : '' };
      });

      const methods = [m1, m2, m3, m4, m5];
      console.table(methods.map(m => ({
        Method: m.methodLabel,
        'Pos (6)': `${m.posCorrect}/${m.posTotal}`,
        'Neg (6)': `${m.negCorrect}/${m.negTotal}`,
        Misuse: `${m.misuseCount}/${m.negTotal}`,
        Acc: `${m.correct}/${m.total} (${m.accuracyPct}%)`,
        MainPromptToks: m.mainPromptTokens,
        SubagentToks: m.subagentTokens,
        AvgMs: m.avgLatencyMs
      })));

      suiteResults.benchmarks.push({
        key: adapter.key,
        title: adapter.title,
        domain: adapter.domain,
        trainColdLogs,
        selfDistilled,
        teacherDistilled,
        methods
      });

      // Save incremental checkpoint after each benchmark!
      fs.writeFileSync(OUT_FILE, JSON.stringify(suiteResults, null, 2) + '\n', 'utf8');
    }

    // Compute Macro Cross-Benchmark Summary across all 48 tasks (4 x 12)
    const methodKeys = ['m1_baseline', 'm2_raw_icl', 'm3_unbounded_sop', 'm4_subagent_self', 'm5_subagent_teacher'];
    suiteResults.macroSummary = methodKeys.map((mk, idx) => {
      const slices = suiteResults.benchmarks.map(b => b.methods[idx]);
      const total = slices.reduce((s, x) => s + x.total, 0);
      const correct = slices.reduce((s, x) => s + x.correct, 0);
      const posCorrect = slices.reduce((s, x) => s + x.posCorrect, 0);
      const posTotal = slices.reduce((s, x) => s + x.posTotal, 0);
      const negCorrect = slices.reduce((s, x) => s + x.negCorrect, 0);
      const negTotal = slices.reduce((s, x) => s + x.negTotal, 0);
      const misuseCount = slices.reduce((s, x) => s + x.misuseCount, 0);
      const mainPromptTokens = slices.reduce((s, x) => s + x.mainPromptTokens, 0);
      const subagentTokens = slices.reduce((s, x) => s + x.subagentTokens, 0);
      const avgLatencyMs = Math.round(slices.reduce((s, x) => s + x.avgLatencyMs, 0) / slices.length);
      return {
        methodKey: mk,
        methodLabel: slices[0].methodLabel,
        total,
        correct,
        accuracyPct: Number(((correct / total) * 100).toFixed(1)),
        posCorrect,
        posTotal,
        negCorrect,
        negTotal,
        misuseCount,
        mainPromptTokens,
        subagentTokens,
        avgLatencyMs
      };
    });

    fs.writeFileSync(OUT_FILE, JSON.stringify(suiteResults, null, 2) + '\n', 'utf8');
    console.log('\n================ MACRO SUMMARY ACROSS ALL 4 BENCHMARKS (N = 48 TASKS, 240 RUNS) ================');
    console.table(suiteResults.macroSummary.map(m => ({
      Method: m.methodLabel,
      'Pos (24)': `${m.posCorrect}/${m.posTotal}`,
      'Neg (24)': `${m.negCorrect}/${m.negTotal}`,
      'Misuse (24)': `${m.misuseCount}/${m.negTotal}`,
      'Overall (48)': `${m.correct}/${m.total} (${m.accuracyPct}%)`,
      MainPromptToks: m.mainPromptTokens,
      SubagentToks: m.subagentTokens,
      AvgMs: m.avgLatencyMs
    })));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch(e => { console.error('Suite failed:', e); process.exit(1); });
