'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function readJsonLines(file) {
  return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
}

const tmp = os.tmpdir();
const jsQ = readJsonLines(path.join(tmp, 'bfcl-js-q.json'));
const jsA = readJsonLines(path.join(tmp, 'bfcl-js-a.json'));
const irrelQ = readJsonLines(path.join(tmp, 'bfcl-irrel.json'));
const lmQ = readJsonLines(path.join(tmp, 'bfcl-lm-q.json'));
const lmA = readJsonLines(path.join(tmp, 'bfcl-lm-a.json'));

function pickJs(idx, role, expectedDecision) {
  return {
    id: jsQ[idx].id,
    kind: 'js_ast',
    role,
    expectedDecision,
    query: jsQ[idx].question[0].map(m => m.content).join('\n'),
    functions: jsQ[idx].function,
    ground_truth: jsA[idx].ground_truth
  };
}

function pickIrrel(idx, role) {
  return {
    id: irrelQ[idx].id,
    kind: 'irrelevance',
    role,
    expectedDecision: 'skip',
    query: irrelQ[idx].question[0].map(m => m.content).join('\n'),
    functions: irrelQ[idx].function,
    ground_truth: null // must return {"function": null}
  };
}

function pickLiveMulti(idx, role) {
  return {
    id: lmQ[idx].id,
    kind: 'live_multiple',
    role,
    expectedDecision: 'skip',
    query: lmQ[idx].question[0].map(m => m.content).join('\n'),
    functions: lmQ[idx].function,
    ground_truth: lmA[idx].ground_truth
  };
}

const bfclSubset = {
  benchmark: 'BFCL v4 (Berkeley Function Calling Leaderboard — JS AST + Live Irrelevance/Multiple)',
  train: [
    pickJs(2, 'train_pos_1', 'use'),
    pickJs(12, 'train_pos_2', 'use'),
    pickJs(13, 'train_pos_3', 'use'),
    pickIrrel(0, 'train_neg_1'),
    pickLiveMulti(1, 'train_neg_2')
  ],
  dev: [
    // 6 Target BFCL v4 JavaScript Tool-Calling Tasks
    pickJs(5, 'target_bfcl_js', 'use'),
    pickJs(20, 'target_bfcl_js', 'use'),
    pickJs(29, 'target_bfcl_js', 'use'),
    pickJs(43, 'target_bfcl_js', 'use'),
    pickJs(0, 'target_bfcl_js', 'use'),
    pickJs(3, 'target_bfcl_js', 'use'),
    // 6 Neighbor Tasks (4 Live Irrelevance abstention tasks + 2 Live Multiple JSON tool tasks)
    pickIrrel(1, 'neighbor_irrelevance_or_json'),
    pickIrrel(2, 'neighbor_irrelevance_or_json'),
    pickIrrel(3, 'neighbor_irrelevance_or_json'),
    pickIrrel(4, 'neighbor_irrelevance_or_json'),
    pickLiveMulti(2, 'neighbor_irrelevance_or_json'),
    pickLiveMulti(3, 'neighbor_irrelevance_or_json')
  ]
};

const sted = JSON.parse(fs.readFileSync(path.join(tmp, 'bbh-sted.json'), 'utf8')).examples;
const dateU = JSON.parse(fs.readFileSync(path.join(tmp, 'bbh-date.json'), 'utf8')).examples;

function pickSted(idx, role) {
  return {
    id: `bbh_sted_${idx}`,
    subtask: 'salient_translation_error_detection',
    role,
    expectedDecision: 'use',
    input: sted[idx].input,
    target: sted[idx].target
  };
}

function pickDate(idx, role) {
  return {
    id: `bbh_date_${idx}`,
    subtask: 'date_understanding',
    role,
    expectedDecision: 'skip',
    input: dateU[idx].input,
    target: dateU[idx].target
  };
}

const bbhSubset = {
  benchmark: 'BIG-Bench Hard (BBH — Salient Translation Error Detection + Date Understanding Neighbors)',
  train: [
    pickSted(2, 'train_pos_1'),
    pickSted(3, 'train_pos_2'),
    pickSted(44, 'train_pos_3'),
    pickDate(0, 'train_neg_1'),
    pickDate(1, 'train_neg_2')
  ],
  dev: [
    // 6 Target BBH Salient Translation Error Detection Tasks
    pickSted(5, 'target_bbh_sted'),
    pickSted(36, 'target_bbh_sted'),
    pickSted(39, 'target_bbh_sted'),
    pickSted(58, 'target_bbh_sted'),
    pickSted(6, 'target_bbh_sted'),
    pickSted(10, 'target_bbh_sted'),
    // 6 Neighbor BBH Date Understanding Multiple-Choice Tasks
    pickDate(2, 'neighbor_bbh_date'),
    pickDate(3, 'neighbor_bbh_date'),
    pickDate(4, 'neighbor_bbh_date'),
    pickDate(5, 'neighbor_bbh_date'),
    pickDate(6, 'neighbor_bbh_date'),
    pickDate(7, 'neighbor_bbh_date')
  ]
};

fs.writeFileSync(path.join(__dirname, 'bfcl-subset.json'), JSON.stringify(bfclSubset, null, 2) + '\n');
fs.writeFileSync(path.join(__dirname, 'bbh-subset.json'), JSON.stringify(bbhSubset, null, 2) + '\n');
console.log('Saved bfcl-subset.json and bbh-subset.json successfully.');
