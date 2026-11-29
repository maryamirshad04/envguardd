/**
 * Anomaly detection bridge.
 *
 * Every audit event is converted to METADATA ONLY (event type, environment name,
 * timestamp, user id, IP, status) and scored by the trained Isolation Forest
 * running in the Python service (envguard_ai/service/server.py). Secret values and
 * keys never leave the Node process, and the model never sees them.
 *
 * If an event is anomalous the user gets a "flag"; while flagged, every sensitive
 * action requires step-up authentication (see utils/stepUp.js). A successful
 * step-up resolves the flag.
 */
const supabase = require('../config/supabase');
const logger = require('./logger');

const FLAG_TTL_MS = 60 * 60 * 1000;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const PROFILE_DAYS = 30;

const ACTION_TO_EVENT_TYPE = {
  SECRET_LISTED: 'secret_read',
  SECRET_REVEALED: 'secret_read',
  SECRET_COPIED: 'secret_read',
  SECRET_EXPORTED: 'secret_read',
  SECRET_CREATED: 'secret_create',
  SECRET_UPDATED: 'secret_create',
  SECRET_IMPORTED: 'secret_create',
  SECRET_SYNCED: 'secret_create',
  SECRET_DELETED: 'secret_delete',
  KEY_ROTATED: 'secret_rotate',
  SHARE_LINK_CREATED: 'secret_share_onetime',
  STEP_UP_FAILED: 'step_up',
};

function serviceUrl() {
  return process.env.ANOMALY_SERVICE_URL || null;
}

function toEvent(row) {
  const meta = row.metadata || {};
  return {
    user_id: row.actor_id,
    timestamp: new Date(row.created_at).toISOString(),
    event_type: ACTION_TO_EVENT_TYPE[row.action],
    environment: String(meta.environmentName || 'development').toLowerCase(),
    ip_address: row.ip_address || '0.0.0.0',
    status: row.action === 'STEP_UP_FAILED' ? 'STEP_UP_FAILED' : 'SUCCESS',
  };
}

async function buildContext(row) {
  const now = new Date(row.created_at).getTime();
  const { data: past } = await supabase
    .from('audit_logs')
    .select('action, created_at, metadata, ip_address, actor_id')
    .eq('actor_id', row.actor_id)
    .gte('created_at', new Date(now - PROFILE_DAYS * WINDOW_MS).toISOString())
    .lt('created_at', row.created_at)
    .order('created_at', { ascending: false })
    .limit(2000);

  const events = (past || []).filter((r) => ACTION_TO_EVENT_TYPE[r.action]).map(toEvent);
  const recent = events.filter((e) => new Date(e.timestamp).getTime() >= now - WINDOW_MS);

  // 30-day baseline: share of production access and daily volume
  let userProfile = null;
  if (events.length >= 10) {
    const prod = events.filter((e) => e.environment === 'production').length;
    const perDay = {};
    for (const e of events) {
      const day = e.timestamp.slice(0, 10);
      perDay[day] = (perDay[day] || 0) + 1;
    }
    const counts = Object.values(perDay);
    const mean = counts.reduce((a, b) => a + b, 0) / counts.length;
    const std = Math.sqrt(counts.reduce((a, b) => a + (b - mean) ** 2, 0) / counts.length);
    userProfile = { prod_ratio: prod / events.length, mean_daily: mean, std_daily: std };
  }
  return { recent, userProfile };
}

async function score(event, recent, userProfile) {
  const url = serviceUrl();
  if (!url) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/score`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event, recent_events: recent, user_profile: userProfile }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`service responded ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Fire-and-forget hook called by logAuditEvent for every stored row. */
function observe(row) {
  if (!row || !row.actor_id || !ACTION_TO_EVENT_TYPE[row.action] || !serviceUrl()) return;
  analyse(row).catch((err) => logger.warn({ error: err.message }, 'Anomaly scoring failed (fail-open)'));
}

async function analyse(row, contextOverride) {
  const event = toEvent(row);
  const { recent, userProfile } = contextOverride || (await buildContext(row));
  const result = await score(event, recent, userProfile);
  if (!result) return null;

  if (result.is_anomalous) {
    await supabase.from('anomaly_flags').insert({
      user_id: row.actor_id,
      company_id: row.metadata?.companyId || null,
      audit_chain_id: row.chain_id,
      audit_seq: row.seq,
      risk_score: result.risk_score,
      anomaly_score: result.anomaly_score,
      factors: result.contributing_factors,
      expires_at: new Date(Date.now() + FLAG_TTL_MS).toISOString(),
    });
    // Lazy require: audit.js requires this module.
    const { logAuditEvent } = require('./audit');
    await logAuditEvent({
      actorId: row.actor_id,
      action: 'ANOMALY_FLAGGED',
      resourceType: 'user',
      resourceId: row.actor_id,
      metadata: {
        companyId: row.metadata?.companyId,
        riskScore: result.risk_score,
        factors: result.contributing_factors,
        triggeredBy: row.action,
      },
    });
    logger.warn({ userId: row.actor_id, risk: result.risk_score, factors: result.contributing_factors }, 'Anomalous access flagged');
  }
  return result;
}

async function isFlagged(userId) {
  const { data, error } = await supabase
    .from('anomaly_flags')
    .select('id')
    .eq('user_id', userId)
    .is('resolved_at', null)
    .gt('expires_at', new Date().toISOString())
    .limit(1);
  if (error) {
    logger.debug({ error: error.message }, 'anomaly_flags lookup failed');
    return false;
  }
  return (data || []).length > 0;
}

async function resolveFlags(userId) {
  await supabase
    .from('anomaly_flags')
    .update({ resolved_at: new Date().toISOString() })
    .eq('user_id', userId)
    .is('resolved_at', null);
}

module.exports = { observe, analyse, isFlagged, resolveFlags, toEvent, ACTION_TO_EVENT_TYPE };
