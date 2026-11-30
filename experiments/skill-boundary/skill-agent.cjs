'use strict';
const { createHash } = require('node:crypto');

// Rules and predicates are supplied by a trusted domain adapter. Traces are data only.
function learn({ trace, rules, features, examples }) {
  const steps = [];
  let after = -1;
  for (const [name, command, output] of rules) {
    const index = trace.findIndex((event, i) => i > after && event.exit_code === 0 &&
      command.test(event.command) && output.test(event.stdout));
    if (index < 0) return { action: 'no_change', reason: '缺少按顺序出现的成功证据：' + name };
    steps.push({ name, index: index + 1, record: trace[index] });
    after = index;
  }
  if (!examples.some(e => e.use === true) || !examples.some(e => e.use === false)) {
    return { action: 'no_change', reason: '需要适用与不适用样例' };
  }
  const keys = Object.keys(features);
  // Breadth-first search returns a shortest conjunction; domain adapters use a small vocabulary.
  let layer = [[]];
  while (layer.length) {
    const next = [];
    for (const set of layer) {
      if (examples.every(e => set.every(k => features[k](e.q)) === e.use)) {
        return { action: 'propose', steps, learned: set, prompt: steps.map(s => s.name).join('\n') };
      }
      for (let i = set.length ? keys.indexOf(set.at(-1)) + 1 : 0; i < keys.length; i++) next.push([...set, keys[i]]);
    }
    layer = next;
  }
  return { action: 'no_change', reason: '现有特征无法区分正反例' };
}

function select({ query, candidate, fingerprint, capabilities, required = [], route }) {
  const result = route(query);
  const missing = required.filter(name => !capabilities.includes(name));
  if (result.decision === 'use' && missing.length) {
    return { ...result, decision: 'unknown', reason: '缺少工具能力：' + missing.join(', '), skill: null };
  }
  return { ...result, skill: result.decision === 'use' ?
    { id: candidate.id, fingerprint, prompt: candidate.prompt } : null };
}

function evaluate({ cases, run, fingerprint }) {
  const rows = cases.map(run);
  if (rows.some(r => r.fingerprint !== fingerprint)) throw Error('评测记录与受测版本不一致');
  return { fingerprint, rows, correctUse: rows.filter(r => r.expected === 'use' && r.decision === 'use').length,
    misuse: rows.filter(r => r.expected !== 'use' && r.decision === 'use').length,
    fixed: rows.filter(r => r.repairOK).length };
}

module.exports = { learn, select, evaluate, digest: value => createHash('sha256').update(JSON.stringify(value)).digest('hex') };
