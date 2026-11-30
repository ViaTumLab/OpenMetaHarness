'use strict';

/**
 * Skill Curator Subagent — Input / Output Contract & Reference Implementation
 *
 * Bridges Main Agent <-> Skill Subagent <-> OpenMetaHarness (SkillEvolutionStore + SkillStore).
 * Supports two isolated subagent invocations:
 *   1. mode = "retrieve" (Pre-task / On-demand skill selection & boundary gating)
 *   2. mode = "distill"  (Post-task contrastive skill extraction & evolution staging)
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { SkillEvolutionStore } = require('../../lib/skill-evolution');
const { syncSkillStore, resolveSkillStore, searchSkillStore } = require('../../lib/skill-store');
const { formatPlanMarker } = require('../../lib/subagent/plan');

const SCHEMA_VERSION = '1.0';
const SUBAGENT_ROLE = 'skill_curator';

function sha256(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * JSON Schema contract definitions for documentation & runtime validation.
 */
const IO_CONTRACT_SCHEMAS = Object.freeze({
  retrieveRequest: {
    schema_version: '1.0',
    mode: 'retrieve',
    run_id: 'string (current main-agent turn id)',
    task: {
      query: 'string (user task / sub-goal)',
      domain_hint: 'string? (optional routing tag)',
      workspace: 'string? (active workspace path)'
    },
    environment: {
      available_tools: 'string[] (capabilities granted to main agent)',
      max_injected_skills: 'number (default: 2)',
      token_budget: 'number (default: 600)'
    }
  },
  retrieveResponse: {
    schema_version: '1.0',
    mode: 'retrieve',
    subagent_role: SUBAGENT_ROLE,
    decision: '"use" | "skip" | "abstain"',
    selected_skills: [
      {
        id: 'string',
        version: 'number',
        fingerprint: 'string (sha256)',
        score: 'number',
        injection_prompt: 'string (compact procedural SOP injected into Main Agent)',
        guardrails: 'string[]'
      }
    ],
    rejected_candidates: [{ id: 'string', reason: 'string' }],
    reason: 'string'
  },
  distillRequest: {
    schema_version: '1.0',
    mode: 'distill',
    plan_marker: 'yan-plan: {"id":"skill-distill","dependsOn":["main-turn"],"acceptance":"candidate staged or skipped"}',
    run_id: 'string (completed source run id)',
    session_id: 'string',
    workspace: 'string',
    task: {
      query: 'string',
      verified_outcome: '"success" | "failure"',
      ground_truth_check: '{ passed: boolean, verifier: string }'
    },
    trajectory: {
      tool_call_count: 'number (>= 4 required by Harness policy)',
      events: 'Array<{ step: number, tool: string, input: object, output: string, ok: boolean }>',
      contrastive_pair: '{ failed_attempt?: object, verified_fix: object }',
      boundary_examples: '{ positive: string[], negative: string[] }'
    }
  },
  distillResponse: {
    schema_version: '1.0',
    mode: 'distill',
    subagent_role: SUBAGENT_ROLE,
    action: '"propose_new" | "reinforce" | "patch_existing" | "discard"',
    candidate: {
      id: 'string',
      name: 'string',
      description: 'string',
      prompt: 'string',
      triggers: 'string[]',
      boundary: {
        positive_predicates: 'string[]',
        negative_exclusions: 'string[]',
        required_tools: 'string[]'
      },
      verification: {
        preconditions: 'string[]',
        postconditions: 'string[]'
      },
      evidence: 'string'
    },
    gate_status: {
      evolution_state: '"observing" | "ready" | "validated" | "promoted" | "discarded"',
      distinct_verified_runs: 'number',
      candidate_digest: 'string',
      reason: 'string'
    }
  }
});

/**
 * Domain boundary predicates available to the Skill Curator for financial / tabular reasoning.
 */
const PREDICATE_LIBRARY = Object.freeze({
  relative_percent_intent: q => /\b(?:percent(?:age)?\s+(?:change|increase|decrease|growth)|growth\s+rate)\b|同比(?:增长率|变化率|增幅|降幅)/i.test(q),
  two_period_comparison: q => /(?:\b(?:from|between)\b[^?]{0,50}\b(?:to|and)\b|\b20\d\d\b[^?]{0,40}\b20\d\d\b|同比|较上年)/i.test(q),
  generic_change_mention: q => /\b(?:change|increase|decrease|growth|difference)\b|变化|增长|变动/i.test(q)
});

const EXCLUSION_LIBRARY = Object.freeze({
  absolute_unit_change_only: q => !/\bpercent(?:age)?\b|率|增幅|%/i.test(q) && /\b(?:what\s+was\s+(?:the\s+)?(?:net\s+)?change|change\s+in\s+(?:millions|billions|thousands|amount)|net\s+change|dollar\s+change)\b|变动额|差额|净变化/i.test(q),
  share_or_ratio_of_total: q => /\b(?:percent(?:age)?\s+of\s+(?:total|revenue|assets)|portion\s+of)\b|占比/i.test(q),
  read_only_explanation: q => /\b(?:explain\s+why|do\s+not\s+calculate)\b|仅解释/i.test(q)
});

class SkillCuratorSubagent {
  constructor({ rootDir, baseCatalog = [], minDistinctRuns = 2 }) {
    this.rootDir = rootDir;
    fs.mkdirSync(rootDir, { recursive: true });
    this.evolutionPath = path.join(rootDir, 'skill-evolution.json');
    this.storeDir = path.join(rootDir, 'skill-store-data');
    this.boundaryRegistryPath = path.join(rootDir, 'skill-boundaries.json');
    this.evolutionStore = new SkillEvolutionStore({
      filePath: this.evolutionPath,
      minDistinctRuns
    });
    this.baseCatalog = baseCatalog;
    this._syncStore();
  }

  _loadBoundaries() {
    try {
      return JSON.parse(fs.readFileSync(this.boundaryRegistryPath, 'utf8'));
    } catch {
      return {};
    }
  }

  _saveBoundary(skillId, boundaryPayload) {
    const map = this._loadBoundaries();
    map[skillId] = boundaryPayload;
    fs.writeFileSync(this.boundaryRegistryPath, JSON.stringify(map, null, 2), 'utf8');
  }

  _promotedSkillsAsCatalog() {
    const boundaries = this._loadBoundaries();
    return this.evolutionStore.list()
      .filter(c => c.status === 'promoted')
      .map(c => ({
        id: c.promotedSkillId || `yan-learned-${c.id}`,
        name: c.name,
        desc: c.description,
        prompt: c.prompt,
        source: 'yan-self-evolution',
        tags: ['learned', 'finqa'],
        triggers: c.triggers || [],
        requires: boundaries[c.id]?.required_tools || [],
        version: 1
      }));
  }

  _syncStore() {
    const merged = [...this.baseCatalog, ...this._promotedSkillsAsCatalog()];
    return syncSkillStore(this.storeDir, merged);
  }

  /**
   * Build delegation marker compatible with OpenMetaHarness lib/subagent/plan.js
   */
  buildDelegationPlan({ id = 'skill-distill', dependsOn = ['main-turn'], acceptance = 'Distill verified trajectory or skip cleanly' } = {}) {
    return formatPlanMarker({ id, dependsOn, acceptance });
  }

  /**
   * Unified Subagent entrypoint invoked by Main Agent or Run Orchestrator.
   */
  handle(request = {}) {
    if (!request || request.schema_version !== SCHEMA_VERSION) {
      throw new Error(`Unsupported schema_version: expected ${SCHEMA_VERSION}`);
    }
    if (request.mode === 'retrieve') return this.retrieve(request);
    if (request.mode === 'distill') return this.distill(request);
    throw new Error(`Unknown SkillSubagent mode: ${request.mode}`);
  }

  /**
   * Mode 1: Post-task contrastive skill distillation.
   */
  distill(request) {
    const { run_id: runId, session_id: sessionId = '', workspace = '', task = {}, trajectory = {} } = request;
    if (task.verified_outcome !== 'success' || !task.ground_truth_check?.passed) {
      return {
        schema_version: SCHEMA_VERSION,
        mode: 'distill',
        subagent_role: SUBAGENT_ROLE,
        action: 'discard',
        candidate: null,
        gate_status: {
          evolution_state: 'discarded',
          distinct_verified_runs: 0,
          candidate_digest: '',
          reason: 'Unverified or failed task runs cannot enter skill distillation.'
        }
      };
    }

    const events = Array.isArray(trajectory.events) ? trajectory.events : [];
    const requiredSteps = [
      ['locate_metric_row', e => e.tool === 'read_table' && e.ok],
      ['align_chronological_periods', e => e.tool === 'parse_period' && e.ok && /base_year.*target_year/.test(e.output)],
      ['select_relative_formula', e => e.tool === 'select_formula' && e.ok && /relative_pct_change/.test(e.output)],
      ['verify_execution_program', e => e.tool === 'compute_program' && e.ok && /divide\(#0,/.test(e.output)]
    ];

    let cursor = -1;
    const matchedEvidence = [];
    for (const [stepName, matcher] of requiredSteps) {
      const idx = events.findIndex((ev, i) => i > cursor && matcher(ev));
      if (idx < 0) {
        return {
          schema_version: SCHEMA_VERSION,
          mode: 'distill',
          subagent_role: SUBAGENT_ROLE,
          action: 'discard',
          candidate: null,
          gate_status: {
            evolution_state: 'discarded',
            distinct_verified_runs: 0,
            candidate_digest: '',
            reason: `Missing required ordered operational evidence: ${stepName}`
          }
        };
      }
      matchedEvidence.push(`${stepName}@step${events[idx].step || idx + 1}`);
      cursor = idx;
    }

    // Induce minimal conjunction of positive predicates separating positive vs negative examples
    const posExamples = trajectory.boundary_examples?.positive || [];
    const negExamples = trajectory.boundary_examples?.negative || [];
    const predKeys = Object.keys(PREDICATE_LIBRARY);
    let learnedPredicates = ['relative_percent_intent', 'two_period_comparison'];
    if (posExamples.length && negExamples.length) {
      let queue = [[]];
      let found = null;
      while (queue.length && !found) {
        const next = [];
        for (const combo of queue) {
          if (combo.length > 0) {
            const posOk = posExamples.every(q => combo.every(k => PREDICATE_LIBRARY[k](q)));
            const negOk = negExamples.every(q => !combo.every(k => PREDICATE_LIBRARY[k](q)));
            if (posOk && negOk) {
              found = combo;
              break;
            }
          }
          const startIdx = combo.length ? predKeys.indexOf(combo[combo.length - 1]) + 1 : 0;
          for (let i = startIdx; i < predKeys.length; i++) next.push([...combo, predKeys[i]]);
        }
        queue = next;
      }
      if (found) learnedPredicates = found;
    }

    const contrastiveNote = trajectory.contrastive_pair?.failed_attempt
      ? ` Pitfall avoided: ${trajectory.contrastive_pair.failed_attempt.error}.`
      : '';

    const promptLines = [
      '# Skill: FinQA Period-Aligned Relative Percentage Change',
      '',
      '## Applicability Boundary',
      '- USE ONLY when the question explicitly asks for **percentage change / percent change / growth rate** across two periods.',
      '- DO NOT USE when the question asks for **change in millions / net change / dollar difference** (use `subtract(v_later, v_earlier)` without division).',
      '',
      '## Standard Operating Procedure (SOP)',
      '1. **Parse Chronological Order First**: SEC 10-K tables frequently list columns newest-to-oldest (e.g., `[2016, 2015]`). Explicitly bind `t_earlier` (base period) and `t_later` (target period) from header year labels—never assume left-to-right order.',
      '2. **Preserve Rate Values**: Even if the metric itself is a percentage rate (e.g., discount rate `3.95%` -> `4.30%`), compute relative change `(v_later - v_earlier) / v_earlier`, NOT percentage-point difference.',
      '3. **Emit & Verify Program**: Construct `subtract(v_later, v_earlier), divide(#0, v_earlier)` and verify denominator equals `v_earlier`.'
    ];

    const candidatePayload = {
      id: 'finqa-yoy-relative-change',
      name: 'FinQA Period-Aligned Relative Change',
      description: 'Calculate period-over-period percentage change or growth rate from financial statement tables with descending year columns.',
      prompt: promptLines.join('\n'),
      triggers: [
        'percentage change',
        'percent change',
        'from 2014 to 2015',
        'from 2015 to 2016',
        'from 2016 to 2017',
        'between 2010 and 2011'
      ],
      boundary: {
        positive_predicates: learnedPredicates,
        negative_exclusions: Object.keys(EXCLUSION_LIBRARY),
        required_tools: ['read_table', 'parse_period', 'compute_program']
      },
      verification: {
        preconditions: [
          'Question explicitly requests percent/percentage change or growth rate across two time periods'
        ],
        postconditions: [
          'Denominator in divide(#0, base) matches chronologically earlier period t_earlier',
          'Neighbor net-change / dollar-difference queries are excluded with zero misuse'
        ]
      },
      evidence: `Verified trace ${runId} (${matchedEvidence.join(' -> ')}).${contrastiveNote}`
    };

    const existingBefore = this.evolutionStore.list().find(c => c.id === candidatePayload.id);
    const recorded = this.evolutionStore.record(candidatePayload, {
      verified: true,
      toolCallCount: Number(trajectory.tool_call_count || events.length),
      runId,
      sessionId,
      workspace
    });

    if (!recorded.ok) {
      return {
        schema_version: SCHEMA_VERSION,
        mode: 'distill',
        subagent_role: SUBAGENT_ROLE,
        action: 'discard',
        candidate: candidatePayload,
        gate_status: {
          evolution_state: 'discarded',
          distinct_verified_runs: 0,
          candidate_digest: '',
          reason: recorded.error
        }
      };
    }

    this._saveBoundary(candidatePayload.id, candidatePayload.boundary);

    return {
      schema_version: SCHEMA_VERSION,
      mode: 'distill',
      subagent_role: SUBAGENT_ROLE,
      action: existingBefore ? 'reinforce' : 'propose_new',
      candidate: candidatePayload,
      gate_status: {
        evolution_state: recorded.candidate.status,
        distinct_verified_runs: recorded.candidate.successfulRuns.length,
        candidate_digest: recorded.candidate.candidateDigest,
        reason: recorded.ready
          ? 'Reached MIN_DISTINCT_SUCCESS_RUNS (2); ready for validation gate & promotion.'
          : 'Recorded in observing state; awaiting a 2nd independent verified run to prevent one-off overfitting.'
      }
    };
  }

  /**
   * Host Gate: Attach benchmark validation evidence and promote into SkillStore.
   */
  validateAndPromote(candidateId, evalEvidence) {
    const attached = this.evolutionStore.attachValidation(candidateId, evalEvidence);
    if (!attached.ok) return attached;
    const gate = this.evolutionStore.canPromote(candidateId, {
      requireValidation: true,
      expectedDigest: evalEvidence.candidateDigest
    });
    if (!gate.ok) return gate;
    const promotedId = `yan-learned-${candidateId}`;
    const promoted = this.evolutionStore.markPromoted(candidateId, promotedId, {
      refinementId: `ref_${evalEvidence.suiteId}`
    });
    const sync = this._syncStore();
    return { ok: true, promotedSkillId: promotedId, candidate: promoted, storeEntries: sync.index?.entries?.length || 0 };
  }

  /**
   * Mode 2: Pre-task skill retrieval + boundary & capability gating.
   */
  retrieve(request, { bypassBoundaryGate = false } = {}) {
    const query = String(request?.task?.query || '').trim();
    const availableTools = Array.isArray(request?.environment?.available_tools)
      ? request.environment.available_tools
      : [];
    const maxSkills = Number(request?.environment?.max_injected_skills || 2);
    const tokenBudget = Number(request?.environment?.token_budget || 600);

    const ranked = searchSkillStore(this.storeDir, query, {
      threshold: bypassBoundaryGate ? 0.08 : 0.24,
      limit: 8
    });
    const boundaries = this._loadBoundaries();
    const selected = [];
    const rejected = [];

    for (const hit of ranked) {
      if (selected.length >= maxSkills) break;
      const rawId = hit.id.replace(/^yan-learned-/, '');
      const boundary = boundaries[rawId];

      // Naive mode (for ablation Group B): skips learned boundary predicates & negative exclusions,
      // relying purely on SkillStore vector/lexical similarity over learned skills
      if (bypassBoundaryGate && !boundary) {
        continue;
      }
      // In gated mode, require either an explicit verified boundary or a high-confidence exact/lexical match (>= 0.38)
      if (!bypassBoundaryGate && !boundary && !hit.exact && hit.score < 0.38) {
        rejected.push({ id: hit.id, reason: `unverified_general_skill_low_score:${hit.score}` });
        continue;
      }
      if (!bypassBoundaryGate && boundary) {
        // 1. Check explicit negative exclusions first (prevents neighbor negative transfer!)
        const triggeredExclusion = (boundary.negative_exclusions || []).find(
          name => EXCLUSION_LIBRARY[name] && EXCLUSION_LIBRARY[name](query)
        );
        if (triggeredExclusion) {
          rejected.push({ id: hit.id, reason: `excluded_by_negative_boundary:${triggeredExclusion}` });
          continue;
        }

        // 2. Check learned positive predicate conjunction
        const missingPredicates = (boundary.positive_predicates || []).filter(
          name => PREDICATE_LIBRARY[name] && !PREDICATE_LIBRARY[name](query)
        );
        if (missingPredicates.length > 0) {
          rejected.push({ id: hit.id, reason: `missing_positive_predicate:${missingPredicates.join(',')}` });
          continue;
        }

        // 3. Check required tool capabilities in Main Agent environment
        const missingTools = (boundary.required_tools || []).filter(t => !availableTools.includes(t));
        if (missingTools.length > 0) {
          rejected.push({ id: hit.id, reason: `missing_capability:${missingTools.join(',')}` });
          return {
            schema_version: SCHEMA_VERSION,
            mode: 'retrieve',
            subagent_role: SUBAGENT_ROLE,
            decision: 'abstain',
            selected_skills: [],
            rejected_candidates: rejected,
            reason: `Matched skill ${hit.id} requires unavailable tools: ${missingTools.join(', ')}`
          };
        }
      }

      const resolved = resolveSkillStore(this.storeDir, hit.id);
      if (!resolved?.skill?.prompt) continue;
      const clippedPrompt = resolved.skill.prompt.slice(0, tokenBudget * 4);
      selected.push({
        id: hit.id,
        version: resolved.skill.version || 1,
        fingerprint: resolved.skill.sha256 || sha256(resolved.skill.prompt),
        score: hit.score,
        injection_prompt: clippedPrompt,
        guardrails: [
          'Bind t_earlier and t_later strictly by header year, never by column position.',
          'Apply divide(#0, v_earlier) only for relative percentage change.'
        ]
      });
    }

    // Supplemental domain recall when vector score ranks below bundled skills on terse phrasing
    if (!selected.length && !bypassBoundaryGate) {
      for (const [rawId, boundary] of Object.entries(boundaries)) {
        const fullId = `yan-learned-${rawId}`;
        if (rejected.some(r => r.id === fullId)) continue;
        const posOk = (boundary.positive_predicates || []).every(k => PREDICATE_LIBRARY[k]?.(query));
        const negHit = (boundary.negative_exclusions || []).some(k => EXCLUSION_LIBRARY[k]?.(query));
        const toolsOk = (boundary.required_tools || []).every(t => availableTools.includes(t));
        if (posOk && !negHit && toolsOk) {
          const resolved = resolveSkillStore(this.storeDir, fullId);
          if (resolved?.skill?.prompt) {
            selected.push({
              id: fullId,
              version: resolved.skill.version || 1,
              fingerprint: resolved.skill.sha256 || sha256(resolved.skill.prompt),
              score: 0.5,
              injection_prompt: resolved.skill.prompt.slice(0, tokenBudget * 4),
              guardrails: ['Supplemental boundary-verified recall']
            });
          }
        }
      }
    }

    if (selected.length > 0) {
      return {
        schema_version: SCHEMA_VERSION,
        mode: 'retrieve',
        subagent_role: SUBAGENT_ROLE,
        decision: 'use',
        selected_skills: selected,
        rejected_candidates: rejected,
        reason: bypassBoundaryGate
          ? `Unbounded top-k semantic match (${selected[0].id}, score=${selected[0].score})`
          : `Boundary-verified match (${selected[0].id}): positive predicates satisfied & zero exclusions triggered.`
      };
    }

    return {
      schema_version: SCHEMA_VERSION,
      mode: 'retrieve',
      subagent_role: SUBAGENT_ROLE,
      decision: 'skip',
      selected_skills: [],
      rejected_candidates: rejected,
      reason: rejected.length
        ? `Skipped candidate skill(s) due to boundary gate (${rejected[0].reason}).`
        : 'No relevant skill above threshold.'
    };
  }
}

module.exports = {
  SCHEMA_VERSION,
  SUBAGENT_ROLE,
  IO_CONTRACT_SCHEMAS,
  PREDICATE_LIBRARY,
  EXCLUSION_LIBRARY,
  SkillCuratorSubagent
};
