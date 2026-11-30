const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SkillEvolutionStore } = require('../lib/skill-evolution');
const { syncSkillStore, resolveSkillStore } = require('../lib/skill-store');

test('trigger-only revision is discoverable after index synchronization', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-trigger-index-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const skill = { id: 'build-repair', name: 'Build repair', prompt: 'Inspect the failed command.' };
  for (const trigger of ['alphasignal', 'betasignal']) {
    assert.equal(syncSkillStore(dir, [{ ...skill, triggers: [trigger] }]).ok, true);
    assert.equal(resolveSkillStore(dir, trigger)?.skill.id, skill.id);
  }
  assert.equal(resolveSkillStore(dir, 'alphasignal'), null);
});

const initial = {
  id: 'build-recovery', name: 'Build recovery', description: 'Repair broken build metadata.',
  prompt: 'Recover the intended package version from local release records and verify the rebuilt artifact before reporting success.',
  triggers: ['missing version'], verification: { postconditions: ['build passes'] },
  evidence: 'A matching local release record supplied the missing version.'
};

for (const [label, change, reusable] of [
  ['identical candidate', {}, true],
  ['new observation only', { evidence: 'A second package reproduced the same repair.' }, true],
  ['broader trigger', { triggers: ['build'] }, false],
  ['changed instructions', { prompt: initial.prompt + ' Prefer the newest version.' }, false],
  ['changed acceptance', { verification: { postconditions: ['command exits'] } }, false],
  ['changed discovery description', { description: 'Handle any release request.' }, false]
]) {
  test('evaluation reuse after ' + label, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-validation-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new SkillEvolutionStore({ filePath: path.join(dir, 'store.json') });
    const record = (value, runId) => store.record(value, { runId, toolCallCount: 4, verified: true }).candidate;
    record(initial, 'one');
    const original = record(initial, 'two');
    const evidence = { ok: true, rubricVersion: 1, candidateDigest: original.candidateDigest };
    assert.equal(store.attachValidation(initial.id, evidence).ok, true);
    const revised = record({ ...initial, ...change }, 'three');
    const gate = () => store.canPromote(initial.id, { requireValidation: true }).ok;
    assert.equal(gate(), reusable);
    assert.equal(store.attachValidation(initial.id, evidence).ok, reusable);
    assert.equal(store.attachValidation(initial.id, { ...evidence, candidateDigest: revised.candidateDigest }).ok, true);
    assert.equal(gate(), true);
  });
}
