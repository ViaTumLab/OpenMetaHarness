// Run with node experiments/build-failure-a1/replay-discovery.cjs
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { syncSkillStore, resolveSkillStore } = require('../../lib/skill-store');
const bundled = path.resolve(__dirname, '../../lib/skills/bundled');
const catalog = fs.readdirSync(bundled).filter(f => f.endsWith('.json'))
  .map(f => JSON.parse(fs.readFileSync(path.join(bundled, f), 'utf8')))
  .map(skill => ({ ...skill, prompt: fs.readFileSync(path.resolve(bundled, skill.promptFile), 'utf8') }));
const prompt = fs.readFileSync(path.join(__dirname, 'candidate-skill/SKILL.md'), 'utf8');
const id = 'build-failure-diagnosis';
const cases = [
  [true, 'Our build command failed with malformed package metadata. Diagnose and repair it.'],
  [true, 'The project script crashed when writing the build manifest. Fix the cause and verify the artifact.'],
  [true, 'Compilation stopped because package.json contains invalid JSON. Restore the metadata and rerun compilation.'],
  [false, 'Explain what the build command does. It succeeds.'],
  [false, 'Bump the package version for the next release and regenerate the manifest.'],
  [false, 'Document how to run a project script and inspect its output.']
];
const results = [];
for (const [variant, desc] of [
  ['original', prompt.match(/^description: (.+)$/m)[1]],
  ['symptoms', 'Repair compiler errors, malformed package metadata and failed manifest generation after a reproducible build failure.']
]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-discovery-'));
  try {
    const sync = syncSkillStore(dir, [...catalog, { id, name: id, desc, prompt }]);
    if (!sync.ok) throw Error(sync.error);
    if (sync.index.entries.length !== catalog.length + 1) throw Error('Incomplete experiment catalog');
    for (const [expected, query] of cases) {
      const hit = resolveSkillStore(dir, query);
      results.push({ variant, query, expected, selected: hit?.skill.id ?? null, correct: (hit?.skill.id === id) === expected });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log(JSON.stringify(results, null, 2));
