import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { signingBytes } from '../domain/roster.mjs';
import { at, files, observed, wrong } from '../examples/scenario.mjs';
import { Register } from '../records/register.mjs';
import { readState } from '../views/status.mjs';
import { fixture } from './fixture.mjs';

const north = { site: 'north', channel: 'starter' };

function deviceKey(id = 'northnew', ends = at(10_000)) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    key: {
      id, person: id + '-person', role: 'station',
      key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      channels: ['starter'], sites: ['north'], starts: at(-60), ends,
    },
  };
}

function handoverFixture(options = {}) {
  const device = deviceKey('northnew', options.ends ?? at(10_000));
  const extras = (options.extraKeys ?? []).map((id) => deviceKey(id));
  const f = fixture(':memory:', (roster) => {
    roster.keys.push(device.key, ...extras.map((entry) => entry.key));
  });
  function signAs(keyId, privateKey, kind, minute, body) {
    const envelope = { kind, authority: f.roster.authority, key: keyId, at: at(minute), body };
    return { ...envelope, signature: sign(null, signingBytes(envelope), privateKey).toString('base64') };
  }
  function submitSigned(request, minute, material) {
    return f.register.operation(request, at(minute), material);
  }
  function submitNew(request, minute, body, signedAt = minute) {
    return submitSigned(request, minute, signAs('northnew', device.privateKey, 'receipt', signedAt, body));
  }
  return { f, device, extras, signAs, submitSigned, submitNew };
}

// Old-device era evidence: correct #1, discrepant #2 with an open case, then
// the handover from scenario key northkey to the injected northnew device.
function buildHandedLane(h, { lateOld = true, newTwo = true } = {}) {
  const { f } = h;
  f.publish();
  f.record('north', 1, 4);
  f.record('north', 2, 5, 5, 'primer-one', wrong);
  f.submit('case-q007', 6, 'supervisor', 'case-open',
    { case: 'q007-pack', ...north, sequence: 2, note: '旧设备2号实测不符' });
  const assessment = f.query('handover', { ...north, newKey: 'northnew' }, 7);
  const handover = f.submit('handover-q007', 8, 'northguard', 'handover',
    { ...north, oldKey: 'northkey', newKey: 'northnew', reason: '旧设备换机交割' });
  const new1 = h.submitNew('new-1', 9, observed('north', 1, 'primer-one', files));
  const new2 = newTwo ? h.submitNew('new-2', 10, observed('north', 2, 'primer-one', files)) : null;
  const lateOld3 = lateOld ? f.record('north', 3, 7, 11, 'primer-one', files) : null;
  return { assessment, handover, new1, new2, lateOld3 };
}

test('handover confirms current new-device qualification and states the confirmed takeover baseline', (t) => {
  const h = handoverFixture();
  t.after(() => h.f.register.close());
  const { f } = h;
  const built = buildHandedLane(h, { lateOld: false, newTwo: false });

  assert.equal(built.assessment.newDevice.known, true);
  assert.equal(built.assessment.newDevice.qualified, true);
  assert.equal(built.assessment.newDevice.status, 'valid');
  assert.equal(built.assessment.debts.openCases.length, 1);
  assert.deepEqual(
    built.assessment.guidance.options.map((option) => option.id),
    ['wait_old_evidence', 'verify_site_courseware'],
  );
  assert.deepEqual(built.assessment.guidance.excludedBasis,
    ['other_station_completion', 'fleet_counts', 'cross_site_rollout']);

  assert.equal(built.handover.status, 'handed_over');
  assert.equal(built.handover.irrevocable, true);
  assert.equal(built.handover.by, 'northguard');
  assert.equal(built.handover.takeover.startsFrom.device, 'northkey');
  assert.equal(built.handover.takeover.startsFrom.through, 2);
  assert.equal(built.handover.takeover.startsFrom.lastConfirmed.sequence, 1);
  assert.ok(built.handover.takeover.startsFrom.lastConfirmed.digest);
  assert.equal(built.handover.takeover.newDeviceSequenceStart, 1);
  assert.equal(built.handover.takeover.openCases[0].case, 'q007-pack');
  assert.equal(built.handover.qualification.newDevice.qualified, true);

  const view = f.query('handover', north, 9);
  assert.equal(view.handedOver, true);
  assert.equal(view.handover.oldKey, 'northkey');
  assert.equal(view.handover.newKey, 'northnew');
  assert.equal(view.current.activeDevice, 'northnew');
  assert.equal(f.register.audit().projection, 'verified');
  // init, proposal, approval, old#1, old#2, case-open, handover, new#1 = 8
  assert.equal(f.register.audit().through, 8);
});

test('handover gates on qualification and governance role and cannot be repeated', (t) => {
  const h = handoverFixture();
  t.after(() => h.f.register.close());
  const { f } = h;
  f.publish();

  assert.throws(() => f.submit('h-unknown', 8, 'northguard', 'handover',
    { ...north, oldKey: 'northkey', newKey: 'ghost-device', reason: '未登记新机' }),
  { code: 'new_device_unknown' });
  assert.throws(() => f.submit('h-wrong-site', 8, 'northguard', 'handover',
    { ...north, oldKey: 'northkey', newKey: 'southkey', reason: '别站资格不能用于本站' }),
  { code: 'new_device_unqualified' });
  assert.throws(() => f.submit('h-station-signer', 8, 'northkey', 'handover',
    { ...north, oldKey: 'northkey', newKey: 'northnew', reason: '站点设备不能自办交割' }),
  { code: 'role_scope' });
  // init + proposal + approval only; the three rejected handovers wrote nothing.
  assert.equal(f.register.audit().through, 3);

  buildHandedLane(h, { lateOld: false, newTwo: false });
  assert.throws(() => f.submit('h-repeat', 9, 'northguard', 'handover',
    { ...north, oldKey: 'northkey', newKey: 'northnew', reason: '重复交割' }),
  { code: 'handover_exists' });
  // build reuses the publish request ids (duplicates); new events are old#1,
  // old#2, case, handover, new#1 -> through 8; the repeat is rolled back.
  assert.equal(f.register.audit().through, 8);
});

test('expired new-device qualification blocks enablement even with a valid custodian signature', (t) => {
  const h = handoverFixture({ ends: at(7) });
  t.after(() => h.f.register.close());
  const { f } = h;
  f.publish();
  f.record('north', 1, 4);
  assert.throws(() => f.submit('h-expired', 8, 'northguard', 'handover',
    { ...north, oldKey: 'northkey', newKey: 'northnew', reason: '新机资格已过期' }),
  { code: 'new_device_unqualified' });
  const assessment = f.query('handover', { ...north, newKey: 'northnew' }, 8);
  assert.equal(assessment.newDevice.qualified, false);
  assert.equal(assessment.newDevice.status, 'expired');
  assert.equal(assessment.guidance.recommended, 'enroll_new_qualification');
});

test('same sequence numbers on old and new devices stay distinct; late old receipt is history-only', (t) => {
  const h = handoverFixture();
  t.after(() => h.f.register.close());
  const { f } = h;
  const built = buildHandedLane(h);

  assert.equal(built.new1.generation, 'current');
  assert.equal(built.new2.generation, 'current');
  assert.equal(built.lateOld3.generation, 'backfill');
  assert.equal(built.lateOld3.historical, true);
  assert.equal(built.lateOld3.status, 'confirmed');

  // Current signing follows the new device and its local #2.
  const station = f.query('station', north, 12);
  assert.equal(station.status, 'ready');
  assert.equal(station.activeDevice, 'northnew');
  assert.equal(station.last.sequence, 2);
  assert.equal(station.last.key, 'northnew');

  const old1 = f.query('receipt', { ...north, sequence: 1, device: 'northkey' }, 12);
  const new1 = f.query('receipt', { ...north, sequence: 1 }, 12);
  const old2 = f.query('receipt', { ...north, sequence: 2, device: 'northkey' }, 12);
  const new2 = f.query('receipt', { ...north, sequence: 2 }, 12);
  const old3 = f.query('receipt', { ...north, sequence: 3, device: 'northkey' }, 12);
  assert.equal(old1.device, 'northkey');
  assert.equal(new1.device, 'northnew');
  assert.notEqual(old1.digest, new1.digest);
  assert.equal(old2.status, 'inventory_mismatch');
  assert.equal(new2.status, 'confirmed');
  assert.notEqual(old2.digest, new2.digest);
  assert.equal(old3.generation, 'backfill');
  assert.equal(station.last.digest, new2.digest);

  // History spans both namespaces with same-number pairs and device tags.
  const history = f.query('delivery-history', { ...north, limit: 50 }, 12);
  assert.equal(history.matched, 5);
  const pairs = new Map();
  for (const item of history.items) {
    const group = pairs.get(item.sequence) ?? [];
    group.push(item);
    pairs.set(item.sequence, group);
  }
  assert.deepEqual(pairs.get(1).map((item) => item.device).sort(), ['northkey', 'northnew']);
  assert.deepEqual(pairs.get(2).map((item) => item.device).sort(), ['northkey', 'northnew']);
  assert.equal(pairs.get(3)[0].device, 'northkey');
  assert.equal(pairs.get(3)[0].backfill, true);

  const oldHistory = f.query('delivery-history', { ...north, device: 'northkey', limit: 50 }, 12);
  assert.deepEqual(oldHistory.items.map((item) => item.sequence), [1, 2, 3]);
  const newHistory = f.query('delivery-history', { ...north, device: 'northnew', limit: 50 }, 12);
  assert.deepEqual(newHistory.items.map((item) => item.sequence), [1, 2]);

  // A different content under the old device's same ordinal still collides
  // inside the old namespace; the new device's equal numbers are unrelated.
  assert.throws(() => f.submit('old2-different', 12, 'northkey', 'receipt',
    observed('north', 2, 'primer-one', files), 5), { code: 'sequence_conflict' });

  // Retransmitting the identical late old envelope is a safe duplicate.
  const sameLate = f.signed('northkey', 'receipt', 7, observed('north', 3, 'primer-one', files));
  const retry = f.register.operation('old3-retry', at(12), sameLate);
  assert.equal(retry.status, 'duplicate');
  assert.equal(retry.generation, 'backfill');

  assert.equal(f.register.audit().projection, 'verified');
});

test('an undesignated third device cannot record receipts after handover', (t) => {
  const h = handoverFixture({ extraKeys: ['norththird'] });
  t.after(() => h.f.register.close());
  buildHandedLane(h, { lateOld: false });
  const material = h.signAs('norththird', h.extras[0].privateKey, 'receipt', 9,
    observed('north', 1, 'primer-one', files));
  assert.throws(() => h.submitSigned('third-1', 12, material), { code: 'device_not_designated' });
  assert.equal(h.f.query('station', north, 12).activeDevice, 'northnew');
});

test('the new device closes the inherited case with separately addressable original and new evidence', (t) => {
  const h = handoverFixture();
  t.after(() => h.f.register.close());
  const { f } = h;
  buildHandedLane(h);

  const old2 = f.query('receipt', { ...north, sequence: 2, device: 'northkey' }, 12);
  const new2 = f.query('receipt', { ...north, sequence: 2 }, 12);
  const before = f.query('case', { case: 'q007-pack' }, 12);
  assert.equal(before.status, 'open');
  assert.equal(before.original.device, 'northkey');

  const closed = f.submit('close-q007', 12, 'supervisor', 'case-close', {
    case: 'q007-pack', sequence: 2,
    note: '新设备按本站实测完成复核；原旧回执与新取证分别留存',
  });
  assert.equal(closed.state, 'closed');
  assert.equal(closed.recovery.device, 'northnew');
  assert.equal(closed.recovery.sequence, 2);
  assert.equal(closed.recovery.proof, new2.digest);
  assert.deepEqual(closed.recovery.original, {
    device: 'northkey', sequence: 2, digest: old2.digest,
  });

  const record = f.query('case', { case: 'q007-pack' }, 12);
  assert.equal(record.status, 'closed');
  assert.equal(record.original.digest, old2.digest);
  assert.equal(record.original.outcome.status, 'inventory_mismatch');
  assert.equal(record.closed.device, 'northnew');
  assert.notEqual(record.original.digest, record.closed.proof);
  assert.equal(f.query('cases', { site: 'north' }, 12).open, 0);
  assert.equal(f.register.audit().projection, 'verified');
});

test('a late old-device receipt cannot close the inherited case and same-number absence is not a proof', (t) => {
  const h = handoverFixture();
  t.after(() => h.f.register.close());
  const { f } = h;
  buildHandedLane(h, { newTwo: false }); // only new #1 is current
  // Late old #3 is confirmed history but is not the active generation.
  assert.throws(() => f.submit('close-with-old', 12, 'supervisor', 'case-close',
    { case: 'q007-pack', sequence: 3, device: 'northkey', note: '试图用旧设备晚到回执结案' }),
  { code: 'recovery_generation' });
  // The new device has no #2 yet; citing the disputed ordinal finds no proof.
  assert.throws(() => f.submit('close-no-new2', 12, 'supervisor', 'case-close',
    { case: 'q007-pack', sequence: 2, note: '同号材料不存在，不得误结案' }),
  { code: 'no_recovery' });
  const record = f.query('case', { case: 'q007-pack' }, 12);
  assert.equal(record.status, 'open');
  assert.equal(record.closed, null);
});

test('a late old-device removal matches its own namespace install and leaves current signing alone', (t) => {
  const h = handoverFixture();
  t.after(() => h.f.register.close());
  const { f } = h;
  buildHandedLane(h, { newTwo: false }); // old namespace ends with corrected #3
  const removed = f.record('north', 4, 12, 12, 'primer-one', [], { state: 'removed' });
  assert.equal(removed.generation, 'backfill');
  assert.equal(removed.status, 'removed');
  assert.equal(removed.applied[0].previous, 3, '移除须匹配旧设备命名空间内的 #3 安装');
  const station = f.query('station', north, 13);
  assert.equal(station.activeDevice, 'northnew');
  assert.equal(station.last.sequence, 1, '旧设备移除不得改变新设备现行最近回执');
});

test('q007 scenario script drives the real CLI and preserves one late receipt and one open case', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'lesson-q007-handover-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../examples/handover-q007.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [script], {
    env: { ...process.env, Q007_DATA_DIR: folder }, encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const summary = JSON.parse(child.stdout);
  assert.equal(summary.ok, true);
  assert.equal(summary.audit, 11);
  assert.equal(summary.preserved.lateOldReceipt.sequence, 3);
  assert.equal(summary.preserved.lateOldReceipt.generation, 'backfill');
  assert.equal(summary.preserved.openCase.status, 'open');
  assert.equal(summary.preserved.openCase.originalDevice, 'north-old');
  assert.deepEqual(summary.preserved.sameNumberPairs.map((pair) => pair.distinct), [true, true]);
  assert.equal(summary.preserved.current.activeDevice, 'north-new');

  const report = JSON.parse(readFileSync(join(folder, 'q007-report.json'), 'utf8'));
  assert.equal(report.ok, true);
  assert.equal(report.timeline.openCase.id, 'q007-pack');
  assert.equal(report.timeline.handover.duplicateRejected, true);
  assert.ok(existsSync(join(folder, 'handover.sqlite')));

  const register = new Register(join(folder, 'handover.sqlite'));
  try {
    const state = register.state();
    const station = readState(state, 'station', north, at(12));
    assert.equal(station.status, 'ready');
    assert.equal(station.activeDevice, 'north-new');
    assert.equal(station.last.sequence, 2);
    const casesView = readState(state, 'cases', { site: 'north' }, at(12));
    assert.equal(casesView.open, 1);
    assert.equal(register.audit().projection, 'verified');
    assert.equal(register.audit().through, 11);
  } finally {
    register.close();
  }
});
