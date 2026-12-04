import { handoverAssessment } from '../distribution/handover.mjs';
import { id, shape } from '../domain/values.mjs';

// Pre-handover duty assessment and post-handover succession inspection.
// Optional newKey/oldKey let the duty officer check a planned replacement
// before signing the handover material; after handover the recorded keys win.
export function handoverView(state, query, at) {
  shape(query, '设备交割查询', ['site', 'channel'], ['newKey', 'oldKey']);
  const site = id(query.site, '站点');
  const channel = id(query.channel, '渠道');
  const newKey = query.newKey === undefined ? undefined : id(query.newKey, '新设备资格');
  const oldKey = query.oldKey === undefined ? undefined : id(query.oldKey, '旧设备资格');
  return handoverAssessment(state, site, channel, at, { newKey, oldKey });
}
