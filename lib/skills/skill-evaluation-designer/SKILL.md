---
name: skill-evaluation-designer
description: Design small, reproducible task sets to evaluate whether an agent Skill is triggered appropriately and improves task outcomes. Use when planning or reviewing Skill experiments, test cases, or acceptance criteria.
---

# Skill Evaluation Designer

Design an evaluation that tests a Skill's observable effect on realistic tasks. Keep the task set small enough to run and inspect, and make each expected result checkable.

## Workflow

1. **State the claim.** Describe the behavior the Skill should improve in one sentence. Separate invocation quality (whether it is selected for the right request) from execution quality (whether it guides a better result).
2. **Choose representative tasks.** Include at least one task that should invoke the Skill, one nearby task that should not, and one variation that tests an important branch or constraint. Use realistic inputs and avoid copying the Skill's wording into every task.
3. **Define checks before running.** For each task, list observable pass conditions and any disqualifying failure. Prefer artifact checks, command results, or explicit required content over subjective impressions. Mark which checks require human review.
4. **Record a baseline.** Run the same tasks without the Skill under the same model, tools, permissions, and workspace conditions. Save prompts, outputs, relevant artifacts, and environment details.
5. **Run with the Skill.** Keep conditions matched to the baseline and record whether the Skill was selected, what it changed, and the resulting checks. Do not silently repair outputs during scoring.
6. **Compare and inspect failures.** Report pass rates per check and concrete regressions. Inspect false invocation, missed invocation, incomplete instructions, and unintended scope expansion separately.
7. **Revise narrowly and rerun.** Change the Skill only to address an observed failure. Re-run affected tasks and the nearby non-trigger task to catch regressions.

## Evidence record

For each run, retain:

- Skill version or content revision
- Task prompt and relevant starting files
- Model and tool configuration
- Whether the Skill was selected
- Pass/fail result for each prewritten check
- Output artifact or concise evidence location
- Reviewer notes for subjective checks

## Guardrails

- Treat a small task set as diagnostic evidence, not proof of general performance.
- Keep evaluation tasks independent where possible. Do not count repeated runs of the same prompt and same starting state as independent task coverage.
- Do not change scoring criteria after seeing results without labeling the evaluation as exploratory and rerunning with fixed criteria.
- Separate skill-trigger failures from task-execution failures so revisions target the right cause.
- Preserve user data and credentials. Use synthetic or redacted inputs when an evaluation does not require real sensitive data.

## Completion

The evaluation is ready when another reviewer can run the tasks under the recorded conditions and apply the checks without guessing what counts as success.
