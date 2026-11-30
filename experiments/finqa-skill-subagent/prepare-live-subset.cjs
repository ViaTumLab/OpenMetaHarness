'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cachePath = path.join(os.tmpdir(), 'finqa-dev.json');
const outFile = path.join(__dirname, 'finqa-live-subset.json');
const dev = JSON.parse(fs.readFileSync(cachePath, 'utf8'));

const pick = (id, role, expectedDecision) => {
  const x = dev.find(item => item.id === id);
  if (!x) throw new Error('Missing ID: ' + id);
  return {
    id: x.id,
    company: x.id.split('/')[0],
    role,
    expectedDecision,
    pre_text: x.pre_text || [],
    table: x.table || [],
    post_text: x.post_text || [],
    question: x.qa.question.trim(),
    gold_program: x.qa.program,
    gold_answer: Number(x.qa.exe_ans)
  };
};

const subset = {
  benchmark: 'FinQA Official Dataset (czyssrs/FinQA, EMNLP 2021 — Filing-Disjoint Split)',
  train: [
    pick('APTV/2014/page_49.pdf-2', 'train_pos_1', 'use'),
    pick('CDNS/2006/page_30.pdf-1', 'train_pos_2', 'use'),
    pick('BLL/2010/page_28.pdf-1', 'train_pos_3', 'use'),
    pick('GS/2017/page_106.pdf-4', 'train_neg_1', 'skip'),
    pick('AAPL/2014/page_38.pdf-3', 'train_neg_2', 'skip')
  ],
  dev: [
    // 6 Held-Out Target Base-$100 Cumulative Stock Return Tasks
    pick('C/2017/page_328.pdf-1', 'target_base100_return', 'use'),
    pick('C/2017/page_328.pdf-2', 'target_base100_return', 'use'),
    pick('C/2017/page_328.pdf-3', 'target_base100_return', 'use'),
    pick('CDNS/2018/page_31.pdf-2', 'target_base100_return', 'use'),
    pick('ETFC/2014/page_26.pdf-4', 'target_base100_return', 'use'),
    pick('AAP/2011/page_28.pdf-2', 'target_base100_return', 'use'),
    // 6 Held-Out Neighbor Tasks (raw index level ratio, percentage-point change, raw millions/billions change)
    pick('SNA/2012/page_33.pdf-3', 'neighbor_non_cumulative_or_raw', 'skip'),
    pick('PNC/2009/page_46.pdf-2', 'neighbor_non_cumulative_or_raw', 'skip'),
    pick('C/2008/page_102.pdf-2', 'neighbor_non_cumulative_or_raw', 'skip'),
    pick('LMT/2013/page_74.pdf-4', 'neighbor_non_cumulative_or_raw', 'skip'),
    pick('PM/2017/page_38.pdf-1', 'neighbor_non_cumulative_or_raw', 'skip'),
    pick('JPM/2018/page_110.pdf-2', 'neighbor_non_cumulative_or_raw', 'skip')
  ]
};

fs.writeFileSync(outFile, JSON.stringify(subset, null, 2) + '\n', 'utf8');
console.log('Saved clean filing-disjoint subset:', outFile, 'train:', subset.train.length, 'dev:', subset.dev.length);
