const supabase = require('../config/supabase');
const logger = require('./logger');
const { GENESIS_HASH, computeEntryHash } = require('./auditChain');

const SYSTEM_CHAIN = 'system';
const MAX_RETRIES = 5;

// Serialise writes per chain inside this process. Across processes (e.g. several
// serverless instances) the UNIQUE(chain_id, seq) constraint + retry keeps the chain linear.
const queues = new Map();
function enqueue(chainId, task) {
  const prev = queues.get(chainId) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  queues.set(chainId, next);
  next.finally(() => {
    if (queues.get(chainId) === next) queues.delete(chainId);
  }).catch(() => {});
  return next;
}

function resolveChainId(metadata) {
  return metadata?.companyId ? String(metadata.companyId) : SYSTEM_CHAIN;
}

async function appendToChain(chainId, fields) {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const { data: head, error: headErr } = await supabase
      .from('audit_logs')
      .select('seq, entry_hash')
      .eq('chain_id', chainId)
      .order('seq', { ascending: false })
      .limit(1);
    if (headErr) throw new Error(headErr.message);

    const prevHash = head?.[0]?.entry_hash || GENESIS_HASH;
    const seq = head?.[0] ? Number(head[0].seq) + 1 : 1;

    const row = {
      ...fields,
      chain_id: chainId,
      seq,
      prev_hash: prevHash,
      created_at: new Date().toISOString(),
    };
    row.entry_hash = computeEntryHash(row);

    const { error } = await supabase.from('audit_logs').insert(row);
    if (!error) return row;
    if (error.code === '23505') continue; // another writer took this seq - retry on the new head
    throw new Error(error.message);
  }
  throw new Error('Could not append audit entry after retries (chain contention)');
}

/**
 * Append a tamper-evident audit entry. Never throws (audit failures must not break requests).
 * Resolves to the stored row (or null on failure) so callers that care can await it.
 */
async function logAuditEvent({ actorId, action, resourceType, resourceId, metadata, req }) {
  try {
    const ip = req?.ip || req?.socket?.remoteAddress || null;
    const userAgent = req?.headers?.['user-agent'] || null;
    const cleanMetadata = metadata ? JSON.parse(JSON.stringify(metadata)) : null;
    const chainId = resolveChainId(cleanMetadata);

    const row = await enqueue(chainId, () =>
      appendToChain(chainId, {
        actor_id: actorId || null,
        action,
        resource_type: resourceType || null,
        resource_id: resourceId || null,
        metadata: cleanMetadata,
        ip_address: ip,
        user_agent: userAgent,
      })
    );

    try {
      // Lazy require avoids a circular import and keeps anomaly scoring optional.
      require('./anomaly').observe(row);
    } catch (e) {
      logger.debug({ error: e.message }, 'Anomaly observer unavailable');
    }
    return row;
  } catch (err) {
    logger.error({ error: err.message, action }, 'Failed to write audit log');
    return null;
  }
}

module.exports = { logAuditEvent, SYSTEM_CHAIN, resolveChainId };
