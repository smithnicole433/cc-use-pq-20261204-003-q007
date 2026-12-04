import { authenticate, keyAt, siteChannel } from '../domain/roster.mjs';
import { day, own, requireThat, scopeKey } from '../domain/values.mjs';
import { laneFor, missingRanges, namespaces, readiness } from './receipts.mjs';

const governanceDelay = 2 * day;

// Current signing qualification of a roster key for one site+channel at time at.
// This is the hard gate before enabling a replacement device.
export function qualificationAt(state, keyId, site, channel, at) {
  const key = own(state.roster.keys, keyId);
  if (!key) {
    return { key: keyId, known: false, qualified: false, status: 'unknown',
      roleOK: false, channelOK: false, siteOK: false };
  }
  const revocation = own(state.revocations, keyId) ?? null;
  let status = 'valid';
  if (revocation && revocation.effective <= at) status = 'revoked';
  else if (at < key.starts) status = 'scheduled';
  else if (at >= key.ends) status = 'expired';
  const roleOK = key.role === 'station';
  const channelOK = key.channels.includes(channel);
  const siteOK = key.sites.length === 0 || key.sites.includes(site);
  return {
    key: key.id, known: true, person: key.person, status,
    qualified: status === 'valid' && Boolean(keyAt(state, keyId, at)) && roleOK && channelOK && siteOK,
    role: key.role, starts: key.starts, ends: key.ends, revocation,
    roleOK, channelOK, siteOK,
  };
}

function namespaceSummary(ns) {
  const frames = Object.values(ns.frames);
  const lastConfirmed = frames
    .filter((frame) => frame.outcome?.status === 'confirmed')
    .sort((a, b) => a.body.sequence - b.body.sequence || a.observed - b.observed)
    .at(-1) ?? null;
  return {
    key: ns.key, status: ns.status, through: ns.through, highest: ns.highest,
    receipts: frames.length, missing: missingRanges(ns),
    pending: frames.filter((frame) => !frame.outcome).length,
    last: ns.latest ? {
      sequence: ns.latest.sequence, device: ns.latest.key, status: ns.latest.status,
      digest: ns.latest.digest ?? null, release: ns.latest.release, observed: ns.latest.observed,
    } : null,
    lastConfirmed: lastConfirmed ? {
      sequence: lastConfirmed.body.sequence, device: lastConfirmed.key,
      digest: lastConfirmed.digest, release: lastConfirmed.body.release, observed: lastConfirmed.observed,
    } : null,
  };
}

// Facts the replaced device still owes the lane: gaps and unapplied frames in
// its namespace plus open cases that cite its receipts. These never block the
// handover itself (the new device may verify the real site courseware), but the
// duty officer must see them before choosing wait-versus-verify.
export function laneDebts(state, lane) {
  const laneKey = scopeKey(lane.site, lane.channel);
  const openCases = Object.values(state.cases)
    .filter((record) => record.lane === laneKey && !record.closed)
    .map((record) => ({
      case: record.id, sequence: record.sequence,
      device: record.original?.device ?? record.device ?? null,
      note: record.note, openedAt: record.openedAt,
    }))
    .sort((left, right) => (left.openedAt - right.openedAt) || (left.case < right.case ? -1 : 1));
  const devices = namespaces(lane).map(namespaceSummary);
  const oldNamespace = lane.handover ? own(lane.devices, lane.handover.oldKey) : lane;
  const missing = missingRanges(oldNamespace);
  const pendingFrames = Object.values(oldNamespace.frames).filter((frame) => !frame.outcome).length;
  return {
    missing, pendingFrames, openCases, devices,
    outstanding: missing.length > 0 || pendingFrames > 0 || openCases.length > 0,
  };
}

// Duty-officer guidance. Completion counts from other stations are deliberately
// absent from every input: the decision basis is this site's measured inventory
// and its own signed receipts.
export function buildGuidance(newQualification, debts) {
  const keyReady = Boolean(newQualification?.qualified);
  const waitOld = {
    id: 'wait_old_evidence',
    title: '继续等待旧设备证据并按历史补录核对',
    detail: '旧设备已签署但尚未送达的回执仍属原设备序号空间；到达后只做历史补录与核对，可补齐缺号、保留差异，但交割已生效，旧证据不再推动现行签收，也不能单独了结移交异常。',
    available: true,
    blocksCurrentTakeover: false,
  };
  const verifySite = {
    id: 'verify_site_courseware',
    title: '另行实测本站真实课件，由新设备接手复核',
    detail: '在现场用 measure 整理本站课件稳定目录，以实测 files 由新设备签署当前发布稿的安装回执；对交割时未结的异常，由负责人凭原回执与新取证分别结案。依据只能是本站实测清单和本站签名。',
    available: keyReady,
    blocksCurrentTakeover: false,
  };
  let recommended;
  if (!keyReady) recommended = 'enroll_new_qualification';
  else if (debts.outstanding) recommended = 'verify_site_courseware';
  else recommended = 'proceed_with_new_device';
  return {
    basis: 'this_site_measured_inventory_and_signed_receipts',
    excludedBasis: ['other_station_completion', 'fleet_counts', 'cross_site_rollout'],
    recommended,
    options: [waitOld, verifySite],
    reminder: '别站完成量只说明其他站点，不能作为本站签署资格、课件状态或异常结案的依据。',
  };
}

export function handoverAssessment(state, site, channel, at, hints = {}) {
  siteChannel(state, site, channel);
  const lane = laneFor(state, site, channel);
  const newKey = hints.newKey ?? lane.handover?.newKey ?? null;
  const oldKey = hints.oldKey ?? lane.handover?.oldKey ?? lane.activeKey ?? lane.latest?.key ?? null;
  const newDevice = newKey ? qualificationAt(state, newKey, site, channel, at) : null;
  const oldDevice = oldKey ? qualificationAt(state, oldKey, site, channel, at) : null;
  const debts = laneDebts(state, lane);
  return {
    site, channel, at,
    handedOver: Boolean(lane.handover),
    handover: lane.handover ?? null,
    current: readiness(state, site, channel, at),
    newDevice, oldDevice, debts,
    guidance: buildGuidance(newDevice, debts),
  };
}

function baselineOf(lane, oldKey) {
  const ns = lane.handover ? own(lane.devices, oldKey) : lane;
  const summary = namespaceSummary(ns);
  return {
    device: oldKey,
    through: ns.through,
    highest: ns.highest,
    latest: summary.last,
    lastConfirmed: summary.lastConfirmed,
    missing: summary.missing,
  };
}

// Signed `handover` material, registered through the same journal as every
// other business operation. The effect is append-only: a lane can be handed
// over at most once and the record can never be revoked or rewritten.
export function registerHandover(state, material, received) {
  const body = material.body;
  const custodian = authenticate(state, material, 'custodian', body.channel, [body.site], received, governanceDelay);
  siteChannel(state, body.site, body.channel);
  const laneKey = scopeKey(body.site, body.channel);
  const lane = laneFor(state, body.site, body.channel);
  requireThat(!lane.handover, 'handover_exists', '该站点渠道已办理设备交割；已生效交割不可撤销或重复办理');
  requireThat(body.oldKey !== body.newKey, 'same_device', '旧设备与新设备资格不能相同');

  const oldQual = qualificationAt(state, body.oldKey, body.site, body.channel, received);
  requireThat(oldQual.known && oldQual.roleOK && oldQual.channelOK && oldQual.siteOK,
    'old_device_scope', '旧设备资格未登记或不覆盖此站点渠道');
  const newQual = qualificationAt(state, body.newKey, body.site, body.channel, received);
  requireThat(newQual.known, 'new_device_unknown', '新设备资格未在受信名册登记，不能启用');
  requireThat(newQual.qualified, 'new_device_unqualified',
    '新设备当前没有本站渠道的有效签署资格（' + newQual.status + '），不能启用');

  // The retired device must be the signer behind the lane's existing evidence.
  const existingFrames = Object.values(lane.frames);
  requireThat(existingFrames.every((frame) => frame.key === body.oldKey),
    'handover_old_evidence', '本渠道已有其他设备的回执，交割旧设备须与现行证据签署设备一致');

  const debts = laneDebts(state, lane);
  const baseline = baselineOf(lane, body.oldKey);
  const guidance = buildGuidance(newQual, debts);
  const record = {
    site: body.site, channel: body.channel,
    oldKey: body.oldKey, newKey: body.newKey, reason: body.reason,
    at: received, signedAt: material.time, by: custodian.id, person: custodian.person,
    baseline, debts, guidance, irrevocable: true,
  };

  // Move the existing shared namespace under the retired device and open an
  // empty local sequence space for the new device (its first record is #1).
  lane.devices = {
    [body.oldKey]: {
      key: body.oldKey, status: 'retired', frames: lane.frames,
      through: lane.through, highest: lane.highest, latest: lane.latest,
    },
  };
  lane.frames = {};
  lane.through = 0;
  lane.highest = 0;
  lane.latest = null;
  lane.activeKey = body.newKey;
  lane.devices[body.newKey] = {
    key: body.newKey, status: 'active', frames: lane.frames,
    through: 0, highest: 0, latest: null,
  };
  lane.handover = record;
  state.lanes[laneKey] = lane;

  return {
    status: 'handed_over',
    lane: laneKey,
    at: received,
    by: custodian.id,
    oldKey: body.oldKey,
    newKey: body.newKey,
    irrevocable: true,
    takeover: {
      startsFrom: baseline,
      newDeviceSequenceStart: 1,
      openCases: debts.openCases,
      guidance,
    },
    qualification: { oldDevice: oldQual, newDevice: newQual },
    debts,
    guidance,
  };
}
