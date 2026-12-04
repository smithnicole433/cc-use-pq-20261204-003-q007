import { authenticate } from '../domain/roster.mjs';
import {
  findReceipt, laneFor, locateReceipts, readiness,
} from './receipts.mjs';
import { day, own, requireThat, scopeKey } from '../domain/values.mjs';

const deviations = ['inventory_mismatch', 'release_unavailable', 'removal_unmatched'];
const signingDelay = 2 * day;

export function openCase(state, material, received) {
  const body = material.body;
  const owner = authenticate(state, material, 'supervisor', body.channel, [body.site], received, signingDelay);
  const lane = laneFor(state, body.site, body.channel);
  let frame;
  if (body.device !== undefined) {
    frame = findReceipt(state, body.site, body.channel, body.sequence, body.device);
    requireThat(frame, 'receipt_not_found', '指定设备没有该序号的回执');
  } else {
    // Default to the currently enabled namespace; a sequence that only exists
    // in retired namespaces is resolved only when it is unique.
    frame = findReceipt(state, body.site, body.channel, body.sequence);
    if (!frame) {
      const hits = locateReceipts(state, body.site, body.channel, body.sequence);
      requireThat(hits.length === 1, 'receipt_device_ambiguous',
        '同一序号存在于多台设备，请在立案材料中指定 device');
      frame = hits[0].frame;
    }
  }
  requireThat(frame && deviations.includes(frame.outcome?.status),
    'no_deviation', '只有已复核的异常回执可以立案');
  requireThat(material.time >= frame.appliedAt, 'case_time', '立案签署早于异常核对');
  requireThat(!own(state.cases, body.case), 'case_exists', '案号已登记');
  const laneKey = scopeKey(body.site, body.channel);
  // The origin is the exact signed receipt on its exact device: equal sequence
  // numbers on different devices are different deviation facts.
  const original = laneKey + '#' + frame.key + '#' + body.sequence;
  requireThat(!own(state.caseOrigins, original), 'deviation_already_filed', '该异常已有处理记录');
  state.caseOrigins[original] = body.case;
  state.cases[body.case] = {
    id: body.case, lane: laneKey, site: body.site, channel: body.channel,
    sequence: body.sequence, device: frame.key, owner: owner.person, openedAt: received, note: body.note,
    original: {
      device: frame.key, sequence: body.sequence, digest: frame.digest,
      release: frame.body.release, outcome: frame.outcome,
    },
    handover: lane.handover ? {
      at: lane.handover.at, oldKey: lane.handover.oldKey, newKey: lane.handover.newKey,
    } : null,
    closed: null,
  };
  return { case: body.case, state: 'open', sequence: body.sequence, device: frame.key, source: frame.digest };
}

export function closeCase(state, material, received) {
  const body = material.body;
  const record = own(state.cases, body.case);
  requireThat(record && !record.closed, 'no_open_case', '没有待处理的异常记录');
  const closer = authenticate(state, material, 'supervisor', record.channel, [record.site], received, signingDelay);
  requireThat(closer.person === record.owner, 'case_owner', '此人员不是异常责任人');
  requireThat(material.time >= record.openedAt, 'case_time', '结案签署早于立案');
  const lane = laneFor(state, record.site, record.channel);
  const deviceKey = body.device ?? (lane.handover ? lane.activeKey : null);
  const proof = findReceipt(state, record.site, record.channel, body.sequence, deviceKey);
  requireThat(proof?.outcome?.status === 'confirmed', 'no_recovery', '恢复须来自立案后的同站点确认回执');
  requireThat(proof.observed > record.openedAt, 'no_recovery', '恢复回执观察时刻须晚于立案');
  if (lane.handover) {
    // After a handover the operative re-review must be signed by the current
    // device. A late old-device receipt is history-only and can never close a
    // case, even when its local sequence equals the original deviation number.
    requireThat(proof.key === lane.activeKey, 'recovery_generation',
      '交割后的结案取证必须来自当前新设备；旧设备晚到回执仅作历史补录');
  }
  if (proof.key === record.original?.device) {
    // Same device sequence space: recovery must be a later ordinal.
    requireThat(body.sequence > record.sequence, 'no_recovery', '恢复序号须晚于异常序号');
  } else {
    // Across the handover the new device restarts its local numbering at 1, so
    // raw ordinals are not comparable; the recorded succession link plus the
    // observation-time and current-proof checks carry the ordering.
    requireThat(lane.handover && record.original?.device === lane.handover.oldKey &&
      proof.key === lane.handover.newKey,
      'case_generation', '结案取证设备与异常原回执之间没有已登记的交割接续关系');
  }
  const current = readiness(state, record.site, record.channel, received);
  requireThat(current.status === 'ready' && current.last &&
    current.last.digest === proof.digest && current.last.key === proof.key &&
    current.last.sequence === body.sequence,
    'proof_not_current', '恢复依据须为现行适用的最近回执');
  record.closed = {
    at: received, sequence: body.sequence, device: proof.key, proof: proof.digest,
    release: proof.body.release, note: body.note,
    // Preserve both halves of the audit trail: the original deviation receipt
    // and the new recovery evidence are separately addressable.
    original: {
      device: record.original.device, sequence: record.original.sequence,
      digest: record.original.digest,
    },
  };
  return { case: body.case, state: 'closed', recovery: record.closed };
}
