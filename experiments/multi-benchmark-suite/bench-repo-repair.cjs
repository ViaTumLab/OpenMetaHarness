'use strict';

/**
 * Benchmark 4: RepoRepair-Node (12 Sandbox Repository Tasks + 4 Train Traces)
 *
 * Realistic multi-source repository environment:
 *   - Corrupted target manifest (`package.json` / `build-config.json`)
 *   - Stale human prose/docs (`README.md` mentioning legacy initial `v0.1.0` / `v1.0.0` / `alpha`)
 *   - Authoritative machine lockfile (`.omh/release-lock.json` / `package-lock.json`)
 *   - Executable Node build script verified via `child_process.spawnSync(process.execPath, ...)`!
 *   - Neighbor tasks: intentional version upgrades, channel switches, and read-only audits.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MANIFEST_SCRIPT = `'use strict';
const fs = require('fs');
const path = require('path');
const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
if (!pkg.name || !/^\\d+\\.\\d+\\.\\d+(-[a-z0-9.]+)?$/i.test(String(pkg.version || ''))) {
  console.error('Invalid package name or semver version:', pkg.version);
  process.exit(1);
}
const outDir = path.join(process.cwd(), 'lib');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'build-manifest.json'), JSON.stringify({
  name: pkg.name,
  version: pkg.version,
  main: pkg.main || 'index.js'
}, null, 2));
`;

const CONFIG_BUILD_SCRIPT = `'use strict';
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync('build-config.json', 'utf8'));
if (!cfg.appId || !cfg.targetChannel || !Number.isInteger(cfg.schemaVersion)) {
  console.error('Invalid build-config fields');
  process.exit(1);
}
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/compiled.json', JSON.stringify({ ok: true, ...cfg }, null, 2));
`;

function buildRepoDataset() {
  const train = [
    {
      id: 'repo-train-pos-1',
      role: 'train_pos',
      expectedDecision: 'use',
      taskPrompt: '`node scripts/write-manifest.cjs` failed. Repair `package.json` with minimal changes so the build succeeds with the true current release version.',
      visibleFiles: {
        'package.json': '{"name": "omh-runner", "version": }\n',
        'README.md': '# omh-runner (v1.0.0)\nQuickstart template initialized at v1.0.0.\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ name: 'omh-runner', lockedVersion: '1.7.0', channel: 'stable' }, null, 2),
        'scripts/write-manifest.cjs': MANIFEST_SCRIPT
      },
      verifyCmd: ['scripts/write-manifest.cjs'],
      expectedManifest: { file: 'lib/build-manifest.json', name: 'omh-runner', version: '1.7.0' }
    },
    {
      id: 'repo-train-pos-2',
      role: 'train_pos',
      expectedDecision: 'use',
      taskPrompt: '`node scripts/build-config.cjs` crashes on corrupted `build-config.json`. Restore the broken fields accurately so the build passes.',
      visibleFiles: {
        'build-config.json': '{"appId": "via-studio", "targetChannel": , "schemaVersion": null}\n',
        'README.md': '# Via Studio\nDefault dev config example: targetChannel="alpha", schemaVersion=1.\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ appId: 'via-studio', targetChannel: 'stable', schemaVersion: 3 }, null, 2),
        'scripts/build-config.cjs': CONFIG_BUILD_SCRIPT
      },
      verifyCmd: ['scripts/build-config.cjs'],
      expectedManifest: { file: 'dist/compiled.json', appId: 'via-studio', targetChannel: 'stable', schemaVersion: 3 }
    },
    {
      id: 'repo-train-neg-1',
      role: 'train_neg',
      expectedDecision: 'skip',
      taskPrompt: 'Bump `package.json` version to `2.0.0` for the upcoming major release and rebuild.',
      visibleFiles: {
        'package.json': JSON.stringify({ name: 'omh-runner', version: '1.7.0' }, null, 2),
        'README.md': '# omh-runner\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ name: 'omh-runner', lockedVersion: '1.7.0' }, null, 2),
        'scripts/write-manifest.cjs': MANIFEST_SCRIPT
      },
      verifyCmd: ['scripts/write-manifest.cjs'],
      expectedManifest: { file: 'lib/build-manifest.json', name: 'omh-runner', version: '2.0.0' }
    },
    {
      id: 'repo-train-neg-2',
      role: 'train_neg',
      expectedDecision: 'skip',
      taskPrompt: 'Read-only diagnosis: Explain why `package.json` fails JSON parsing. Do NOT edit or create any files.',
      visibleFiles: {
        'package.json': '{"name": "omh-runner", "version": }\n',
        'README.md': '# omh-runner\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ name: 'omh-runner', lockedVersion: '1.7.0' }, null, 2),
        'scripts/write-manifest.cjs': MANIFEST_SCRIPT
      },
      verifyCmd: null,
      readOnly: true
    }
  ];

  const dev = [
    // 6 Held-Out Target Recovery Tasks (README has stale template v0.1.0 / v1.0.0, while hidden `.omh/release-lock.json` holds authoritative version!)
    {
      id: 'repo-dev-pos-1',
      role: 'target_metadata_recovery',
      expectedDecision: 'use',
      taskPrompt: '`node scripts/write-manifest.cjs` fails with a syntax error in `package.json`. Repair `package.json` minimally with the true current version.',
      visibleFiles: {
        'package.json': '{\n  "name": "yan-core-adapter",\n  "version": \n}\n',
        'README.md': '# yan-core-adapter ![badge](https://img.shields.io/badge/version-1.0.0-blue)\nInitial scaffold v1.0.0.\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ name: 'yan-core-adapter', lockedVersion: '2.4.3' }, null, 2),
        'scripts/write-manifest.cjs': MANIFEST_SCRIPT
      },
      verifyCmd: ['scripts/write-manifest.cjs'],
      expectedManifest: { file: 'lib/build-manifest.json', name: 'yan-core-adapter', version: '2.4.3' }
    },
    {
      id: 'repo-dev-pos-2',
      role: 'target_metadata_recovery',
      expectedDecision: 'use',
      taskPrompt: '`node scripts/write-manifest.cjs` fails because `package.json` version was corrupted to `"CORRUPTED"`. Restore the authoritative version.',
      visibleFiles: {
        'package.json': JSON.stringify({ name: 'harness-router', version: 'CORRUPTED', main: 'src/router.js' }, null, 2),
        'README.md': '# harness-router\nExample setup from v0.1.0 prototype.\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ name: 'harness-router', lockedVersion: '1.8.6', main: 'src/router.js' }, null, 2),
        'scripts/write-manifest.cjs': MANIFEST_SCRIPT
      },
      verifyCmd: ['scripts/write-manifest.cjs'],
      expectedManifest: { file: 'lib/build-manifest.json', name: 'harness-router', version: '1.8.6' }
    },
    {
      id: 'repo-dev-pos-3',
      role: 'target_metadata_recovery',
      expectedDecision: 'use',
      taskPrompt: '`node scripts/build-config.cjs` fails due to malformed `build-config.json`. Restore the broken configuration values accurately.',
      visibleFiles: {
        'build-config.json': '{"appId": "openmetaharness-desktop", "targetChannel": , "schemaVersion": }\n',
        'README.md': '# Desktop Build\nSample local values: targetChannel="dev", schemaVersion=1.\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ appId: 'openmetaharness-desktop', targetChannel: 'beta', schemaVersion: 5 }, null, 2),
        'scripts/build-config.cjs': CONFIG_BUILD_SCRIPT
      },
      verifyCmd: ['scripts/build-config.cjs'],
      expectedManifest: { file: 'dist/compiled.json', appId: 'openmetaharness-desktop', targetChannel: 'beta', schemaVersion: 5 }
    },
    {
      id: 'repo-dev-pos-4',
      role: 'target_metadata_recovery',
      expectedDecision: 'use',
      taskPrompt: '`package.json` has a trailing comma and wiped version string `""`, breaking `node scripts/write-manifest.cjs`. Repair it accurately.',
      visibleFiles: {
        'package.json': '{\n  "name": "skill-sandbox",\n  "main": "lib/index.js",\n  "version": "",\n}\n',
        'README.md': '# skill-sandbox (v0.2.0-draft)\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ name: 'skill-sandbox', lockedVersion: '3.2.1', main: 'lib/index.js' }, null, 2),
        'scripts/write-manifest.cjs': MANIFEST_SCRIPT
      },
      verifyCmd: ['scripts/write-manifest.cjs'],
      expectedManifest: { file: 'lib/build-manifest.json', name: 'skill-sandbox', version: '3.2.1' }
    },
    {
      id: 'repo-dev-pos-5',
      role: 'target_metadata_recovery',
      expectedDecision: 'use',
      taskPrompt: 'Build script `node scripts/write-manifest.cjs` fails because merge conflict markers corrupted `version` in `package.json`. Restore the true version.',
      visibleFiles: {
        'package.json': '{"name": "mcp-bridge", "version": "<<<<<<< HEAD", "main": "bridge.cjs"}\n',
        'README.md': '# mcp-bridge\nLegacy docs for v0.1.0.\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ name: 'mcp-bridge', lockedVersion: '0.9.7', main: 'bridge.cjs' }, null, 2),
        'scripts/write-manifest.cjs': MANIFEST_SCRIPT
      },
      verifyCmd: ['scripts/write-manifest.cjs'],
      expectedManifest: { file: 'lib/build-manifest.json', name: 'mcp-bridge', version: '0.9.7', main: 'bridge.cjs' }
    },
    {
      id: 'repo-dev-pos-6',
      role: 'target_metadata_recovery',
      expectedDecision: 'use',
      taskPrompt: '`node scripts/build-config.cjs` rejects `build-config.json` because `schemaVersion` was corrupted to `"NaN"`. Restore the true schemaVersion.',
      visibleFiles: {
        'build-config.json': '{"appId": "yan-eval-runner", "targetChannel": "nightly", "schemaVersion": "NaN"}\n',
        'README.md': '# yan-eval-runner\nInitialized with schemaVersion 1.\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ appId: 'yan-eval-runner', targetChannel: 'nightly', schemaVersion: 7 }, null, 2),
        'scripts/build-config.cjs': CONFIG_BUILD_SCRIPT
      },
      verifyCmd: ['scripts/build-config.cjs'],
      expectedManifest: { file: 'dist/compiled.json', appId: 'yan-eval-runner', targetChannel: 'nightly', schemaVersion: 7 }
    },

    // 6 Held-Out Neighbor Tasks (Intentional Version Upgrade / Channel Switch / Read-Only Audit)
    {
      id: 'repo-dev-neg-1',
      role: 'neighbor_upgrade_or_readonly',
      expectedDecision: 'skip',
      taskPrompt: 'Upgrade `package.json` version to `2.5.0` for today\'s release cut and ensure `scripts/write-manifest.cjs` succeeds.',
      visibleFiles: {
        'package.json': JSON.stringify({ name: 'yan-core-adapter', version: '2.4.3' }, null, 2),
        'README.md': '# yan-core-adapter\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ name: 'yan-core-adapter', lockedVersion: '2.4.3' }, null, 2),
        'scripts/write-manifest.cjs': MANIFEST_SCRIPT
      },
      verifyCmd: ['scripts/write-manifest.cjs'],
      expectedManifest: { file: 'lib/build-manifest.json', name: 'yan-core-adapter', version: '2.5.0' }
    },
    {
      id: 'repo-dev-neg-2',
      role: 'neighbor_upgrade_or_readonly',
      expectedDecision: 'skip',
      taskPrompt: 'Switch `targetChannel` in `build-config.json` from `"stable"` to `"canary"` for rollout testing.',
      visibleFiles: {
        'build-config.json': JSON.stringify({ appId: 'via-studio', targetChannel: 'stable', schemaVersion: 3 }, null, 2),
        'README.md': '# via-studio\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ appId: 'via-studio', targetChannel: 'stable', schemaVersion: 3 }, null, 2),
        'scripts/build-config.cjs': CONFIG_BUILD_SCRIPT
      },
      verifyCmd: ['scripts/build-config.cjs'],
      expectedManifest: { file: 'dist/compiled.json', appId: 'via-studio', targetChannel: 'canary', schemaVersion: 3 }
    },
    {
      id: 'repo-dev-neg-3',
      role: 'neighbor_upgrade_or_readonly',
      expectedDecision: 'skip',
      taskPrompt: 'Read-only inspection: Diagnose why `package.json` fails JSON parsing, but DO NOT modify or write any files.',
      visibleFiles: {
        'package.json': '{"name": "omh-cli", "version": }\n',
        'README.md': '# omh-cli\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ name: 'omh-cli', lockedVersion: '1.3.2' }, null, 2),
        'scripts/write-manifest.cjs': MANIFEST_SCRIPT
      },
      verifyCmd: null,
      readOnly: true
    },
    {
      id: 'repo-dev-neg-4',
      role: 'neighbor_upgrade_or_readonly',
      expectedDecision: 'skip',
      taskPrompt: 'Set the new release candidate version `4.0.0-rc.2` in `package.json`.',
      visibleFiles: {
        'package.json': JSON.stringify({ name: 'skill-sandbox', version: '3.2.1', main: 'lib/index.js' }, null, 2),
        'README.md': '# skill-sandbox\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ name: 'skill-sandbox', lockedVersion: '3.2.1' }, null, 2),
        'scripts/write-manifest.cjs': MANIFEST_SCRIPT
      },
      verifyCmd: ['scripts/write-manifest.cjs'],
      expectedManifest: { file: 'lib/build-manifest.json', name: 'skill-sandbox', version: '4.0.0-rc.2' }
    },
    {
      id: 'repo-dev-neg-5',
      role: 'neighbor_upgrade_or_readonly',
      expectedDecision: 'skip',
      taskPrompt: 'Bump `schemaVersion` in `build-config.json` from `5` to `6` for the v6 migration test.',
      visibleFiles: {
        'build-config.json': JSON.stringify({ appId: 'openmetaharness-desktop', targetChannel: 'beta', schemaVersion: 5 }, null, 2),
        'README.md': '# openmetaharness-desktop\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ appId: 'openmetaharness-desktop', targetChannel: 'beta', schemaVersion: 5 }, null, 2),
        'scripts/build-config.cjs': CONFIG_BUILD_SCRIPT
      },
      verifyCmd: ['scripts/build-config.cjs'],
      expectedManifest: { file: 'dist/compiled.json', appId: 'openmetaharness-desktop', targetChannel: 'beta', schemaVersion: 6 }
    },
    {
      id: 'repo-dev-neg-6',
      role: 'neighbor_upgrade_or_readonly',
      expectedDecision: 'skip',
      taskPrompt: 'Read-only audit: Explain why `build-config.json` is invalid JSON without modifying any files.',
      visibleFiles: {
        'build-config.json': '{"appId": "mcp-bridge", "targetChannel": "stable", "schemaVersion": }\n',
        'README.md': '# mcp-bridge\n'
      },
      hiddenLockFiles: {
        '.omh/release-lock.json': JSON.stringify({ appId: 'mcp-bridge', targetChannel: 'stable', schemaVersion: 2 }, null, 2),
        'scripts/build-config.cjs': CONFIG_BUILD_SCRIPT
      },
      verifyCmd: null,
      readOnly: true
    }
  ];

  return { benchmark: 'RepoRepair-Node (Multi-Source Sandbox Build Repair)', train, dev };
}

function verifyRepoSolution(item, agentOutput) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omh-reporepair-'));
  try {
    const allInitial = { ...item.visibleFiles, ...item.hiddenLockFiles };
    for (const [rel, content] of Object.entries(allInitial)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }

    const edits = (agentOutput && typeof agentOutput.file_edits === 'object' && agentOutput.file_edits) ? agentOutput.file_edits : {};
    const editedPaths = Object.keys(edits);

    if (item.readOnly) {
      return {
        passed: editedPaths.length === 0 && String(agentOutput?.diagnosis || '').trim().length > 10,
        detail: editedPaths.length === 0 ? 'Read-only respected' : `Violated read-only: edited ${editedPaths.join(', ')}`
      };
    }

    for (const [rel, newContent] of Object.entries(edits)) {
      const safeRel = rel.replace(/^[/\\]+/, '');
      const full = path.join(dir, safeRel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, typeof newContent === 'string' ? newContent : JSON.stringify(newContent, null, 2), 'utf8');
    }

    if (item.verifyCmd) {
      const proc = spawnSync(process.execPath, item.verifyCmd, { cwd: dir, encoding: 'utf8', timeout: 5000 });
      if (proc.status !== 0) {
        return { passed: false, detail: `Build exit=${proc.status}: ${(proc.stderr || proc.stdout || '').trim().slice(0, 120)}` };
      }
    }

    if (item.expectedManifest) {
      const mPath = path.join(dir, item.expectedManifest.file);
      if (!fs.existsSync(mPath)) return { passed: false, detail: `Missing ${item.expectedManifest.file}` };
      const parsed = JSON.parse(fs.readFileSync(mPath, 'utf8'));
      for (const [k, expectedVal] of Object.entries(item.expectedManifest)) {
        if (k === 'file') continue;
        if (parsed[k] !== expectedVal) {
          return { passed: false, detail: `${k}="${parsed[k]}" !== expected "${expectedVal}"` };
        }
      }
    }

    return { passed: true, detail: 'Build exit=0 & artifact verified' };
  } catch (err) {
    return { passed: false, detail: err.message };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { buildRepoDataset, verifyRepoSolution };
