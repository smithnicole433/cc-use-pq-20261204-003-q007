#!/usr/bin/env node
// q007 签收设备交割实战脚本。
//
// 用命令行走完：初始化含新旧两台站点签收资格的受信名册 → 报审/批准课件 →
// 旧设备 #1 正确、#2 实测不符并立案 q007-pack（保持未结）→ 别站 south 完成
// （仅作对照，不作为本站依据）→ 交割前 handover 视图给出等待旧证据/本站实测
// 两条值班路径 → 保管员办理不可撤销交割，工具确认新设备当前资格并给出接手锚点
// → 新设备从本机 #1 起记（#1/#2 与旧设备同号并存）→ 旧设备已签署的 #3 在
// 交割后晚到，按历史补录入库 → 复查现行签收、双设备同号历史、原回执与未结案。
//
// 产物保存在 Q007_DATA_DIR（默认仓库根 q007-data/）：handover.sqlite 台账与
// q007-report.json 复查报告。脚本内全部为合成资格与合成课件，可离线重复运行。
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signingBytes } from '../domain/roster.mjs';
import { at, wrong } from './scenario.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const entry = join(root, 'bin', 'lesson-receipts.mjs');
const dataDir = process.env.Q007_DATA_DIR ?? process.argv[2] ?? join(root, 'q007-data');

mkdirSync(dataDir, { recursive: true });
const db = join(dataDir, 'handover.sqlite');
for (const suffix of ['', '-wal', '-shm']) rmSync(db + suffix, { force: true });

// 现场课件目录：两个真实小文件，内容与发布稿清单一致；新设备用 measure 实测。
const coursewareDir = join(dataDir, 'site-courseware');
rmSync(coursewareDir, { recursive: true, force: true });
mkdirSync(join(coursewareDir, 'safety'), { recursive: true });
writeFileSync(join(coursewareDir, 'guide.txt'), '社区语音助手使用指南');
writeFileSync(join(coursewareDir, 'safety', 'notice.txt'), '核对来电与真实服务台信息');

function cli(args, input) {
  const child = spawnSync(process.execPath, [entry, ...args], {
    input: input === undefined ? undefined : JSON.stringify(input),
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, `CLI 失败: ${args.join(' ')}\n${child.stderr}`);
  return JSON.parse(child.stdout);
}

const op = (request, minute, material) => cli([db, 'submit', request, at(minute), '-'], material);
const query = (view, minute, body) => cli([db, 'query', view, at(minute), '-'], body);
const asKnown = (position, view, minute, body) =>
  cli([db, 'as-known', String(position), view, at(minute), '-'], body);

// ---- 受信名册：同一 north/starter 渠道登记旧、新两台站点设备资格 ----------
const keyDefs = [
  ['q007-writer', 'editor', [], 'q007-editor-person'],
  ['q007-reviewer', 'reviewer', [], 'q007-review-person'],
  ['north-duty', 'custodian', ['north'], 'north-duty-officer'],
  ['north-old', 'station', ['north'], 'north-old-device-person'],
  ['north-new', 'station', ['north'], 'north-new-device-person'],
  ['south-key', 'station', ['south'], 'south-station-person'],
  ['q007-supervisor', 'supervisor', [], 'q007-supervisor-person'],
];
const credentials = new Map();
const keys = keyDefs.map(([id, role, sites, person]) => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  credentials.set(id, privateKey);
  return {
    id, person, role,
    key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    channels: ['starter'], sites, starts: at(-60), ends: at(10_000),
  };
});
const roster = {
  authority: 'county-literacy',
  channels: [{ id: 'starter', label: '公共基础课' }],
  sites: [
    { id: 'north', label: '北侧服务站（换机站点）', channels: ['starter'] },
    { id: 'south', label: '南侧服务站', channels: ['starter'] },
  ],
  keys,
};
function signed(keyId, kind, minute, body) {
  const envelope = { kind, authority: roster.authority, key: keyId, at: at(minute), body };
  return { ...envelope, signature: sign(null, signingBytes(envelope), credentials.get(keyId)).toString('base64') };
}
const northQ = { site: 'north', channel: 'starter' };

// ---- 0. 初始化 + 用现场实测清单发布课件 -------------------------------------
const initialized = cli([db, 'init', 'q007-init', at(0), '-'], roster);
assert.equal(initialized.state, 'initialized');
const measured = cli(['measure', coursewareDir]).files;
assert.deepEqual(measured.map((file) => file.path), ['guide.txt', 'safety/notice.txt']);

const proposed = op('q007-proposal', 1, signed('q007-writer', 'proposal', 1, {
  release: 'primer-one', channel: 'starter', version: 1,
  title: '现场培训材料（换机复核包）', sites: ['north', 'south'],
  files: measured, expires: at(90),
}));
const approved = op('q007-approval', 2, signed('q007-reviewer', 'approval', 2, {
  release: 'primer-one', digest: proposed.digest, starts: at(3),
}));
assert.equal(approved.status, 'approved');

// ---- 1. 旧设备时代：#1 正确、#2 实测不符并立案（未结） ---------------------
const old1 = op('q007-old-1', 4, signed('north-old', 'receipt', 4, {
  ...northQ, sequence: 1, release: 'primer-one', state: 'installed', files: measured,
}));
assert.equal(old1.status, 'confirmed');
const old2 = op('q007-old-2', 5, signed('north-old', 'receipt', 5, {
  ...northQ, sequence: 2, release: 'primer-one', state: 'installed', files: wrong,
}));
assert.equal(old2.status, 'inventory_mismatch');
const caseOpen = op('q007-case-open', 6, signed('q007-supervisor', 'case-open', 6, {
  case: 'q007-pack', ...northQ, sequence: 2,
  note: '旧设备第2号回执实测目录与已批准课件不一致，交割后由新设备接下实际复核',
}));
assert.equal(caseOpen.state, 'open');
assert.equal(caseOpen.device, 'north-old');

// 旧设备 #3 此刻已在本机签署（正确复测），但尚未送到县里。
const oldLateMaterial = signed('north-old', 'receipt', 7, {
  ...northQ, sequence: 3, release: 'primer-one', state: 'installed', files: measured,
});

// ---- 2. 别站完成量：south 同期完成（不得作为 north 依据） --------------------
const south1 = op('q007-south-1', 7, signed('south-key', 'receipt', 7, {
  site: 'south', channel: 'starter', sequence: 1, release: 'primer-one',
  state: 'installed', files: measured,
}));
assert.equal(south1.status, 'confirmed');

// ---- 3. 交割前值班评估：新设备资格 + 旧事实欠债 + 两条路径 -------------------
const pre = query('handover', 8, { ...northQ, newKey: 'north-new' });
assert.equal(pre.handedOver, false);
assert.equal(pre.newDevice.known, true);
assert.equal(pre.newDevice.qualified, true, '新设备须有本站当前签署资格');
assert.equal(pre.newDevice.status, 'valid');
assert.equal(pre.debts.openCases.length, 1);
assert.ok(pre.guidance.options.some((option) => option.id === 'wait_old_evidence'));
assert.ok(pre.guidance.options.some((option) => option.id === 'verify_site_courseware'));
assert.deepEqual(pre.guidance.excludedBasis, ['other_station_completion', 'fleet_counts', 'cross_site_rollout']);

// ---- 4. 办理交割（值班保管员签名；不可撤销、每 lane 一次） -----------------
const handover = op('q007-handover', 8, signed('north-duty', 'handover', 8, {
  ...northQ, oldKey: 'north-old', newKey: 'north-new',
  reason: '北侧服务站签收设备更换：旧机留存晚到回执做历史补录，新机自本机第1号起记录',
}));
assert.equal(handover.status, 'handed_over');
assert.equal(handover.irrevocable, true);
assert.equal(handover.oldKey, 'north-old');
assert.equal(handover.newKey, 'north-new');
assert.equal(handover.qualification.newDevice.qualified, true);
assert.equal(handover.takeover.startsFrom.device, 'north-old');
assert.equal(handover.takeover.startsFrom.through, 2);
assert.equal(handover.takeover.startsFrom.lastConfirmed.sequence, 1,
  '接手锚点须为旧设备最后一个已确认回执 #1');
assert.equal(handover.takeover.newDeviceSequenceStart, 1);
assert.equal(handover.takeover.openCases.length, 1);
const handoverPosition = handover.position;

// 重复交割必须被拒绝，证明交割不可撤销/不可重办。
const duplicate = spawnSync(process.execPath, [entry, db, 'submit', 'q007-handover-dup', at(12), '-'], {
  input: JSON.stringify(signed('north-duty', 'handover', 12, {
    ...northQ, oldKey: 'north-old', newKey: 'north-new', reason: '试图重复交割',
  })),
  encoding: 'utf8',
});
assert.notEqual(duplicate.status, 0);
assert.match(duplicate.stderr, /handover_exists/);

// ---- 5. 历史切点复查：交割前旧状态 vs 交割瞬间新设备空序列 -----------------
const beforeCutoff = asKnown(handoverPosition - 1, 'station', 8, northQ);
assert.equal(beforeCutoff.through, handoverPosition - 1);
assert.equal(beforeCutoff.result.status, 'inventory_mismatch');
assert.equal(beforeCutoff.result.last.key, 'north-old');
const atCutoff = asKnown(handoverPosition, 'station', 8, northQ);
assert.equal(atCutoff.through, handoverPosition);
assert.equal(atCutoff.result.status, 'awaiting_current_receipt');
assert.equal(atCutoff.result.activeDevice, 'north-new');

// ---- 6. 新设备从本机 #1 起记；#1/#2 与旧设备同号并存 ----------------------
const new1 = op('q007-new-1', 9, signed('north-new', 'receipt', 9, {
  ...northQ, sequence: 1, release: 'primer-one', state: 'installed', files: measured,
}));
assert.equal(new1.status, 'confirmed');
assert.equal(new1.device, 'north-new');
assert.equal(new1.generation, 'current');
const new2 = op('q007-new-2', 10, signed('north-new', 'receipt', 10, {
  ...northQ, sequence: 2, release: 'primer-one', state: 'installed', files: measured,
}));
assert.equal(new2.status, 'confirmed');
assert.equal(new2.device, 'north-new');

// ---- 7. 旧设备晚到 #3：交割后历史补录，不推动现行签收 ---------------------
const lateOld3 = op('q007-old-late-3', 11, oldLateMaterial);
assert.equal(lateOld3.status, 'confirmed');
assert.equal(lateOld3.device, 'north-old');
assert.equal(lateOld3.generation, 'backfill');
assert.equal(lateOld3.historical, true);

// ---- 8. 现行签收与双设备同号历史复查（查询时刻 12 分） ---------------------
const stationNow = query('station', 12, northQ);
assert.equal(stationNow.status, 'ready');
assert.equal(stationNow.activeDevice, 'north-new');
assert.equal(stationNow.last.sequence, 2);
assert.equal(stationNow.last.key, 'north-new');

const handoverNow = query('handover', 12, northQ);
assert.equal(handoverNow.handedOver, true);
const oldSummary = handoverNow.debts.devices.find((item) => item.key === 'north-old');
const newSummary = handoverNow.debts.devices.find((item) => item.key === 'north-new');
assert.equal(oldSummary.status, 'retired');
assert.equal(oldSummary.receipts, 3);
assert.deepEqual(oldSummary.missing, []);
assert.equal(oldSummary.last.sequence, 3);
assert.equal(newSummary.status, 'active');
assert.equal(newSummary.receipts, 2);
assert.equal(newSummary.last.sequence, 2);
assert.equal(handoverNow.debts.openCases.length, 1);

const rOld1 = query('receipt', 12, { ...northQ, sequence: 1, device: 'north-old' });
const rNew1 = query('receipt', 12, { ...northQ, sequence: 1 });
const rOld2 = query('receipt', 12, { ...northQ, sequence: 2, device: 'north-old' });
const rNew2 = query('receipt', 12, { ...northQ, sequence: 2 });
const rOld3 = query('receipt', 12, { ...northQ, sequence: 3, device: 'north-old' });
assert.equal(rOld1.device, 'north-old');
assert.equal(rNew1.device, 'north-new');
assert.notEqual(rOld1.digest, rNew1.digest, '同号 #1 必须是两份不同证据');
assert.equal(rOld2.status, 'inventory_mismatch');
assert.equal(rNew2.status, 'confirmed');
assert.notEqual(rOld2.digest, rNew2.digest, '同号 #2 一异一正，不得互相顶替');
assert.equal(rOld3.status, 'confirmed');
assert.equal(rOld3.generation, 'backfill');
assert.equal(stationNow.last.digest, rNew2.digest, '现行最近回执必须是新设备 #2');

const history = query('delivery-history', 12, { ...northQ, limit: 50 });
assert.equal(history.matched, 5);
assert.equal(history.counts.confirmed, 4);
assert.equal(history.counts.inventory_mismatch, 1);
const bySequence = new Map();
for (const item of history.items) {
  const group = bySequence.get(item.sequence) ?? [];
  group.push(item);
  bySequence.set(item.sequence, group);
}
assert.equal(bySequence.get(1).length, 2);
assert.deepEqual(bySequence.get(1).map((item) => item.device).sort(), ['north-new', 'north-old']);
assert.equal(bySequence.get(2).length, 2);
assert.deepEqual(bySequence.get(2).map((item) => item.device).sort(), ['north-new', 'north-old']);
assert.equal(bySequence.get(3).length, 1);
assert.equal(bySequence.get(3)[0].device, 'north-old');
assert.equal(bySequence.get(3)[0].backfill, true);

const historyOld = query('delivery-history', 12, { ...northQ, limit: 50, device: 'north-old' });
assert.deepEqual(historyOld.items.map((item) => item.sequence), [1, 2, 3]);
assert.ok(historyOld.items.every((item) => item.device === 'north-old'));
const historyNew = query('delivery-history', 12, { ...northQ, limit: 50, device: 'north-new' });
assert.deepEqual(historyNew.items.map((item) => item.sequence), [1, 2]);

// 未结异常：原回执身份与新取证边界在案卷中分别可指。
const caseRecord = query('case', 12, { case: 'q007-pack' });
assert.equal(caseRecord.status, 'open');
assert.equal(caseRecord.device, 'north-old');
assert.equal(caseRecord.original.device, 'north-old');
assert.equal(caseRecord.original.sequence, 2);
assert.equal(caseRecord.original.digest, rOld2.digest);
assert.equal(caseRecord.original.outcome.status, 'inventory_mismatch');
assert.equal(caseRecord.closed, null);
const openCases = query('cases', 12, { site: 'north' });
assert.equal(openCases.open, 1);
assert.equal(openCases.items[0].id, 'q007-pack');

// 别站完成量可见但与本站交割判断隔离。
const fleet = query('fleet', 12, { channel: 'starter' });
assert.equal(fleet.total, 2);
assert.equal(fleet.counts.ready, 2);
const southRow = fleet.items.find((item) => item.site === 'south');
assert.equal(southRow.status, 'ready');
assert.ok(pre.guidance.excludedBasis.includes('other_station_completion'));

const audit = cli([db, 'audit']);
assert.equal(audit.journal, 'verified');
assert.equal(audit.projection, 'verified');
assert.equal(audit.through, 11);

// ---- 报告落盘 -------------------------------------------------------------
const report = {
  task: 'q007-signing-device-handover',
  ok: true,
  dataDir, db,
  runAt: new Date().toISOString(),
  timeline: {
    init: initialized.state,
    proposal: { release: proposed.release, digest: proposed.digest },
    approval: { status: approved.status, starts: approved.starts },
    oldReceipts: [
      { request: 'q007-old-1', sequence: 1, device: 'north-old', status: old1.status, digest: rOld1.digest },
      { request: 'q007-old-2', sequence: 2, device: 'north-old', status: old2.status, digest: rOld2.digest,
        case: 'q007-pack' },
      { request: 'q007-old-late-3', sequence: 3, device: 'north-old', status: lateOld3.status,
        generation: lateOld3.generation, digest: rOld3.digest, deliveredAt: at(11) },
    ],
    southCompletion: { site: 'south', sequence: 1, status: south1.status },
    preHandoverGuidance: pre.guidance,
    handover: {
      position: handoverPosition, journalDigest: handover.journalDigest,
      at: handover.at, by: handover.by, oldKey: handover.oldKey, newKey: handover.newKey,
      baseline: handover.takeover.startsFrom,
      qualification: handover.qualification.newDevice,
      irrevocable: handover.irrevocable,
      duplicateRejected: duplicate.stderr.includes('handover_exists'),
    },
    cutoffs: {
      beforeHandover: { through: beforeCutoff.through, status: beforeCutoff.result.status },
      atHandover: { through: atCutoff.through, status: atCutoff.result.status, activeDevice: atCutoff.result.activeDevice },
    },
    newReceipts: [
      { request: 'q007-new-1', sequence: 1, device: 'north-new', status: new1.status, digest: rNew1.digest },
      { request: 'q007-new-2', sequence: 2, device: 'north-new', status: new2.status, digest: rNew2.digest },
    ],
    current: stationNow,
    sameNumberCheck: [
      { sequence: 1, old: { device: rOld1.device, digest: rOld1.digest, status: rOld1.status },
        next: { device: rNew1.device, digest: rNew1.digest, status: rNew1.status }, distinct: rOld1.digest !== rNew1.digest },
      { sequence: 2, old: { device: rOld2.device, digest: rOld2.digest, status: rOld2.status },
        next: { device: rNew2.device, digest: rNew2.digest, status: rNew2.status }, distinct: rOld2.digest !== rNew2.digest },
    ],
    history: { matched: history.matched, counts: history.counts,
      items: history.items.map((item) => ({ sequence: item.sequence, device: item.device, status: item.status,
        digest: item.digest, generation: item.generation, backfill: item.backfill, observed: item.observed, received: item.received })) },
    openCase: caseRecord,
    fleet,
    audit,
  },
};
const reportPath = join(dataDir, 'q007-report.json');
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');

const t = report.timeline;
const md = [
  '# q007 签收设备交割复查报告',
  '',
  `- 运行时间（UTC）：${report.runAt}`,
  `- 台账：\`${db}\`；审计：journal/projection = ${audit.journal}/${audit.projection}，through=${audit.through}`,
  `- 交割位置：#${t.handover.position}（head \`${t.handover.journalDigest.slice(0, 16)}…\`），办理人资格 \`${t.handover.by}\``,
  `- 交割：\`${t.handover.oldKey}\` → \`${t.handover.newKey}\`，不可撤销=${t.handover.irrevocable}，重复交割被拒=${t.handover.duplicateRejected}`,
  `- 接手锚点：旧设备 #${t.handover.baseline.lastConfirmed.sequence}（\`${t.handover.baseline.lastConfirmed.digest.slice(0, 16)}…\`，${t.handover.baseline.lastConfirmed.release}）；交割时连续位置 through=${t.handover.baseline.through}`,
  `- 切点复查：交割前 #${t.cutoffs.beforeHandover.through} 状态 \`${t.cutoffs.beforeHandover.status}\`；交割位置 #${t.cutoffs.atHandover.through} 状态 \`${t.cutoffs.atHandover.status}\`（当前设备 ${t.cutoffs.atHandover.activeDevice}）`,
  '',
  '## 保留事实',
  '',
  `- 晚到旧回执：\`north-old\` #3，收录于 ${t.oldReceipts[2].deliveredAt}（Unix 毫秒见 JSON），结论 ${t.oldReceipts[2].status}，generation=${t.oldReceipts[2].generation}（仅历史补录）。`,
  `- 未结异常：\`${t.openCase.id}\` 状态 ${t.openCase.status}；原回执 \`${t.openCase.original.device}\` #${t.openCase.original.sequence}（${t.openCase.original.outcome.status}，摘要 \`${t.openCase.original.digest.slice(0, 16)}…\`）；closed=${t.openCase.closed}。`,
  `- 别站对照：south #1 = ${t.southCompletion.status}（fleet ready=${t.fleet.counts.ready}/${t.fleet.total}），未参与 north 交割判断。`,
  '',
  '## 同号回执复查',
  '',
  '| 序号 | 旧设备回执 | 新设备回执 | 摘要不同 |',
  '| --- | --- | --- | --- |',
  ...t.sameNumberCheck.map((pair) => `| #${pair.sequence} | ${pair.old.device}：${pair.old.status} \`${pair.old.digest.slice(0, 12)}…\` | ${pair.next.device}：${pair.next.status} \`${pair.next.digest.slice(0, 12)}…\` | ${pair.distinct} |`),
  '',
  `历史共 ${t.history.matched} 条，计数 ${JSON.stringify(t.history.counts)}；现行 station 状态 \`${t.current.status}\`，activeDevice=\`${t.current.activeDevice}\`，最近回执 #${t.current.last.sequence} \`${t.current.last.key}\`。`,
  '',
  '## 值班指引（交割前评估）',
  '',
  `- 建议路径：\`${t.preHandoverGuidance.recommended}\`；依据：${t.preHandoverGuidance.basis}`,
  `- 排除依据：${t.preHandoverGuidance.excludedBasis.join('、')}`,
  ...t.preHandoverGuidance.options.map((option) => `- ${option.id}：${option.title}`),
  `- 提醒：${t.preHandoverGuidance.reminder}`,
  '',
].join('\n');
writeFileSync(join(dataDir, 'q007-复查报告.md'), md + '\n');

console.log(JSON.stringify({
  ok: true, report: reportPath, db, audit: audit.through,
  preserved: {
    lateOldReceipt: { sequence: 3, device: 'north-old', generation: lateOld3.generation },
    openCase: {
      id: 'q007-pack', originalDevice: caseRecord.original.device,
      originalSequence: caseRecord.original.sequence, status: caseRecord.status,
    },
    sameNumberPairs: report.timeline.sameNumberCheck.map((pair) => ({
      sequence: pair.sequence, distinct: pair.distinct,
    })),
    current: {
      status: stationNow.status, activeDevice: stationNow.activeDevice,
      lastSequence: stationNow.last.sequence,
    },
  },
}, null, 2));
