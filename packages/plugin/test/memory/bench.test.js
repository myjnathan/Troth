/**
 * Retrieval budget at scale: 200 000 memories, a hit in under 10 ms.
 *
 * Source: written for Troth's test suite. No third-party code adapted.
 *
 * The setup writes straight into the store table and then rebuilds the index, because this test
 * is about the retrieval path, not about the write gate. Everything the query path does is
 * exercised: tokenizing the query, the ranked statement with its ACL, hydration from the store,
 * and the defence-in-depth re-check.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createSearchIndex } from '../../src/memory/search.js';
import { createMemory } from '../../src/memory/memory.js';
import { memoryTable } from '../../src/memory/store.js';
import { person } from './helpers.js';

const SCALE = 200_000;
const BUDGET_MS = 10;
const ITERATIONS = 30;

const viewer = person('u_alice', { orgId: 'org_acme', clearance: 'internal' });

/** Two-character names, the case the platform tokenizers cannot serve. */
function namePool(size) {
  const surnames = '张王李赵陈刘杨黄周吴徐孙胡朱高林何郭马罗';
  const given = Array.from({ length: 150 }, (_, k) => String.fromCodePoint(0x4e00 + k));
  const names = [];
  for (const surname of surnames) {
    for (const character of given) names.push(surname + character);
  }
  return names.slice(0, size);
}

const WORDS = [
  '支付', '网关', '限流', '策略', '上线', '季度', '预算', '审批', '合同', '供应商', '发票', '报销',
  '排期', '需求', '评审', '缺陷', '回归', '发布', '回滚', '监控', '告警', '日志', '权限', '密钥',
  '证书', '域名', '备案', '合规', '审计', '培训', '招聘', '绩效', '晋升', '离职', '转岗', '出差',
  '会议室', '周报', '月报', '季报', '年度', '目标', '里程碑', '风险', '依赖', '阻塞', '延期', '变更',
  '验收', '交付', '客户', '渠道', '伙伴', '竞品', '定价', '折扣', '续费', '流失', '留存', '转化',
  '漏斗', '投放', '素材', '文案', '落地页', '注册', '激活', '客单价', '毛利率', '现金流', '回款',
  '账期', '法务', '知识产权', '商标', '专利', '开源', '许可证', '数据出境', '个人信息', '隐私',
  '安全', '漏洞', '补丁', '应急', '演练', '备份', '恢复', '容灾', '高可用', '负载均衡', '缓存',
  '数据库', '索引', '分库', '分表', '主从', '消息队列', '定时任务', '调度', '链路追踪', '指标',
  '大盘', '看板', '报表', '导出', '导入', '同步', '异步', '幂等', '重试', '超时', '熔断', '降级',
];

const LATIN = [
  'api', 'gateway', 'rate-limit', 'sla', 'slo', 'p99', 'k8s', 'docker', 'redis', 'mysql', 'kafka',
  'ci', 'cd', 'pr', 'review', 'deploy', 'rollback', 'alert', 'oncall', 'runbook', 'postmortem',
  'okr', 'kpi', 'roi', 'arr', 'mrr', 'churn', 'ltv', 'cac', 'arpu', 'gdpr', 'soc2',
];

function buildRecords(scale) {
  const names = namePool(2000);
  const records = new Array(scale);
  for (let i = 0; i < scale; i += 1) {
    const first = names[i % names.length];
    const second = names[(i * 7) % names.length];    const words = [0, 1, 2, 3, 4, 5].map(k => WORDS[(i * 31 + k * 17) % WORDS.length]);
    const latin = [0, 1].map(k => LATIN[(i * 13 + k * 5) % LATIN.length]);
    records[i] = {
      id: `mem_${i}`,
      ownership: 'organizational',
      owner: 'org_acme',
      agent: null,
      scope: 'default',
      type: 'note',
      classification: i % 97 === 0 ? 'secret' : 'internal',
      content: `${first}负责${words[0]}${words[1]}的${words[2]}，与${second}在${words[3]}会议上确认${words[4]}${words[5]}，${latin[0]} ${latin[1]}。`,
      source_ref: null,
      rev: 1,
      origin: { sessionId: null },
      valid_from: 1_700_000_000_000 + i,
      valid_to: null,
      created_by: 'u_alice',
      approved_by: null,
      superseded_by: null,
    };
  }
  return { records, names };
}

function measure(run, iterations = ITERATIONS) {
  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const started = performance.now();
    run();
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  return {
    p50: samples[Math.floor(iterations * 0.5)],
    p95: samples[Math.floor(iterations * 0.95)],
    max: samples[iterations - 1],
  };
}

test(`a hit at ${SCALE.toLocaleString('en-US')} memories stays under ${BUDGET_MS} ms`, async t => {
  const { records, names } = buildRecords(SCALE);
  const store = { kind: 'memory', memories: memoryTable(), pending: memoryTable(), async close() {} };
  for (const record of records) await store.memories.put(record.id, record);

  const index = await createSearchIndex();
  const memory = createMemory({ store, index });
  const buildStarted = performance.now();
  memory.rebuildIndex();
  const buildMs = performance.now() - buildStarted;

  t.diagnostic(`index build: ${buildMs.toFixed(0)} ms for ${SCALE} records`);

  const queries = {
    'two-character name': names[0],
    'another name': names[777],
    'name + word': `${names[3]} 限流`,
    'hot word': '支付',
    'three-character word': '消息队列',
    'hot latin': 'api',
    'latin pair': 'api p99',
    'phrase across words': `${names[0]}负责`,
    'miss': '不存在的词',
  };

  // Warm the prepared statements and the page cache once, then measure.
  for (const query of Object.values(queries)) memory.search(query, viewer, { limit: 20 });

  const report = [];
  for (const [label, query] of Object.entries(queries)) {
    let hits = 0;
    const timing = measure(() => {
      hits = memory.search(query, viewer, { limit: 20 }).hits.length;
    });
    report.push(`${label.padEnd(22)} hits=${String(hits).padStart(3)} p50=${timing.p50.toFixed(2)}ms p95=${timing.p95.toFixed(2)}ms max=${timing.max.toFixed(2)}ms`);
    assert.ok(timing.p95 < BUDGET_MS, `${label} exceeded the budget: p95 ${timing.p95.toFixed(2)} ms`);
    if (label !== 'miss') {
      assert.ok(hits > 0, `${label} should recall something at this scale`);
    }
  }

  // A single character cannot use the index and falls back to a scan. It is reported rather
  // than asserted: the budget is a word-level budget, and the scan is documented as slower.
  const scan = measure(() => memory.search('张', viewer, { limit: 20 }), 5);
  report.push(`${'single character (scan)'.padEnd(22)} p50=${scan.p50.toFixed(2)}ms max=${scan.max.toFixed(2)}ms`);
  assert.equal(memory.search('张', viewer, { limit: 20 }).degraded.scan, true);

  for (const line of report) t.diagnostic(line);
  assert.equal(memory.status().diagnostics.droppedAfterRecheck, 0);
  memory.dispose();
});
