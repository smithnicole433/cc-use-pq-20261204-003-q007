import { authenticate, keyAt, siteChannel } from '../domain/roster.mjs';
import { compareInventory } from '../domain/protocol.mjs';
import { activeRelease, releaseState, targetedRelease } from './catalog.mjs';
import { Rejected, day, hash, own, requireThat, scopeKey } from '../domain/values.mjs';

const receiveDelay = 14 * day;
const allowedAhead = 128;

// A lane is one site+channel sequence. Before a device handover the lane keeps a
// single shared sequence space (lane.frames/through/highest). After a handover
// the live namespace belongs to the designated new device and is mirrored on
// the lane fields for the current-signing views; every retired device keeps its
// own namespace in lane.devices so equal local numbers never collapse.
export function laneFor(state, site, channel) {
  const key = scopeKey(site, channel);
  return own(state.lanes, key) ?? {
    site, channel, through: 0, latest: null, highest: 0, frames: {},
    activeKey: null, handover: null, devices: {},
  };
}

function frameAt(ns, sequence) {
  return own(ns.frames, sequence);
}

// Every sequence namespace a lane currently holds evidence in. The legacy lane
// itself is returned for lanes that have never undergone a handover.
export function namespaces(lane) {
  if (lane.handover) return Object.values(lane.devices);
  return [{ key: lane.activeKey ?? null, status: 'shared', frames: lane.frames,
    through: lane.through, highest: lane.highest, latest: lane.latest }];
}

export function allFrames(lane) {
  return namespaces(lane).flatMap((ns) => Object.values(ns.frames));
}

export function namespaceFor(lane, keyId) {
  if (lane.handover) return own(lane.devices, keyId) ?? null;
  return lane;
}

function checkOrder(ns, sequence, observed) {
  for (let candidate = sequence - 1; candidate >= Math.max(ns.through, 1); candidate--) {
    const earlier = frameAt(ns, candidate);
    if (earlier) {
      requireThat(earlier.observed <= observed, 'receipt_order', '观察时刻早于前一回执');
      break;
    }
  }
  for (let candidate = sequence + 1; candidate <= ns.highest; candidate++) {
    const later = frameAt(ns, candidate);
    if (later) {
      requireThat(observed <= later.observed, 'receipt_order', '观察时刻晚于后一回执');
      break;
    }
  }
}

function decide(state, lane, ns, current) {
  const { release: id, state: action } = current.body;
  const release = targetedRelease(state, id, lane.site, lane.channel);
  // Removal matches the preceding observation in the SAME device namespace;
  // after a handover lane.latest belongs to the active new device.
  const previous = ns.latest;
  if (action === 'removed') {
    if (previous?.release === id && previous.action === 'installed') {
      return { status: 'removed', previous: previous.sequence };
    }
    return { status: 'removal_unmatched', previous: previous?.sequence ?? null };
  }
  const published = activeRelease(state, lane.site, lane.channel, current.observed);
  const publication = releaseState(state, release.approval ? release : null, current.observed);
  if (published?.release !== id || publication !== 'published') {
    return { status: 'release_unavailable', publication, expected: published?.release ?? null };
  }
  const difference = compareInventory(release.files, current.body.files);
  if (Object.values(difference).some((items) => items.length)) {
    return { status: 'inventory_mismatch', difference };
  }
  return { status: 'confirmed', digest: release.digest };
}

function apply(state, lane, ns, frame, received) {
  const outcome = decide(state, lane, ns, frame);
  frame.appliedAt = received;
  frame.outcome = outcome;
  ns.through = frame.body.sequence;
  ns.latest = {
    sequence: frame.body.sequence, observed: frame.observed, key: frame.key,
    digest: frame.digest, status: outcome.status, release: frame.body.release,
    action: frame.body.state,
  };
  return { sequence: ns.through, ...outcome };
}

// Mirror the active namespace counters onto the lane so the existing
// current-signing projections (readiness, station view, coverage) keep reading
// the device that is currently enabled.
function mirrorActive(lane, ns) {
  lane.frames = ns.frames;
  lane.through = ns.through;
  lane.highest = ns.highest;
  lane.latest = ns.latest ?? null;
}

export function acceptReceipt(state, material, received) {
  const body = material.body;
  siteChannel(state, body.site, body.channel);
  targetedRelease(state, body.release, body.site, body.channel);
  const lane = laneFor(state, body.site, body.channel);
  const digest = hash(material.original);
  const signer = authenticate(state, material, 'station', body.channel, [body.site], received, receiveDelay);

  let ns;
  let generation;
  if (lane.handover) {
    if (signer.id === lane.activeKey) {
      ns = own(lane.devices, signer.id);
      requireThat(ns && ns.status === 'active', 'device_not_designated', '当前设备命名空间缺失');
      generation = 'current';
    } else if (own(lane.devices, signer.id)) {
      // The replaced device may still deliver already-signed receipts. They are
      // admitted into its retired namespace as historical backfill only.
      ns = lane.devices[signer.id];
      requireThat(ns.status === 'retired', 'device_not_designated', '该设备不在本渠道交割序列中');
      generation = 'backfill';
    } else {
      throw new Rejected('device_not_designated',
        '交割后只接受指定新设备的现行回执；其他设备须先办理交割');
    }
  } else {
    ns = lane;
    generation = 'shared';
  }

  const former = frameAt(ns, body.sequence);
  if (former) {
    requireThat(former.digest === digest, 'sequence_conflict', '同一设备同序号的回执内容不同');
    return {
      status: 'duplicate', through: ns.through, sequence: body.sequence,
      device: signer.id, generation, historical: generation === 'backfill', applied: [],
    };
  }
  requireThat(body.sequence > ns.through && body.sequence <= ns.through + allowedAhead,
    'sequence_window', '回执超过待补录窗口');
  checkOrder(ns, body.sequence, material.time);
  const frame = {
    body, observed: material.time, received, key: signer.id, digest,
    appliedAt: null, outcome: null, generation,
  };
  ns.frames[body.sequence] = frame;
  ns.highest = Math.max(ns.highest, body.sequence);
  state.lanes[scopeKey(body.site, body.channel)] = lane;
  const applied = [];
  for (let next; (next = frameAt(ns, ns.through + 1));) {
    applied.push(apply(state, lane, ns, next, received));
  }
  if (generation === 'current') mirrorActive(lane, ns);
  return {
    sequence: body.sequence,
    status: frame.outcome?.status ?? 'awaiting_prior_receipt',
    through: ns.through, device: signer.id, generation,
    historical: generation === 'backfill', applied,
  };
}

export function missingRanges(ns) {
  const ranges = [];
  for (let index = ns.through + 1; index <= ns.highest;) {
    if (frameAt(ns, index)) {
      index += 1;
      continue;
    }
    const start = index;
    while (index <= ns.highest && !frameAt(ns, index)) index += 1;
    ranges.push({ start, end: index - 1 });
  }
  return ranges;
}

export function readiness(state, site, channel, at) {
  siteChannel(state, site, channel);
  const lane = laneFor(state, site, channel);
  const publication = activeRelease(state, site, channel, at);
  const publicationStatus = releaseState(state, publication, at);
  const last = lane.latest;
  let status;
  if (publicationStatus !== 'published') status = publicationStatus;
  else if (lane.through < lane.highest) status = 'awaiting_prior_receipt';
  else if (!last || last.release !== publication.release) status = 'awaiting_current_receipt';
  else if (last.status !== 'confirmed') status = last.status;
  else if (!keyAt(state, last.key, at)) status = 'station_proof_inactive';
  else status = 'ready';
  return {
    site, channel, status, expected: publication?.release ?? null, publicationStatus,
    through: lane.through, highest: lane.highest, last,
    missing: missingRanges(lane),
    activeDevice: lane.activeKey ?? last?.key ?? null,
    handover: lane.handover ? {
      at: lane.handover.at, oldKey: lane.handover.oldKey, newKey: lane.handover.newKey, by: lane.handover.by,
    } : null,
  };
}

// Resolve one receipt. With deviceKey the lookup is restricted to that device
// namespace; without it the currently enabled (active/legacy) namespace wins.
export function findReceipt(state, site, channel, sequence, deviceKey = null) {
  siteChannel(state, site, channel);
  const lane = laneFor(state, site, channel);
  if (deviceKey !== null) {
    const ns = namespaceFor(lane, deviceKey);
    return ns ? frameAt(ns, sequence) ?? null : null;
  }
  return frameAt(lane, sequence) ?? null;
}

// Locate a sequence across every device namespace. Returns one hit per holding
// namespace, each tagged with whether it is the currently active generation.
export function locateReceipts(state, site, channel, sequence, deviceKey = null) {
  siteChannel(state, site, channel);
  const lane = laneFor(state, site, channel);
  if (deviceKey !== null) {
    const ns = namespaceFor(lane, deviceKey);
    const frame = ns ? frameAt(ns, sequence) : null;
    return frame ? [{ frame, device: frame.key, status: ns.status ?? 'shared',
      active: !lane.handover || ns.status === 'active' }] : [];
  }
  const hits = [];
  for (const ns of namespaces(lane)) {
    const frame = frameAt(ns, sequence);
    if (frame) {
      hits.push({ frame, device: frame.key, status: ns.status ?? 'shared',
        active: !lane.handover || ns.status === 'active' });
    }
  }
  return hits;
}
