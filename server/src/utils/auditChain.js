/**
 * Hash-chained audit log helpers (pure functions, no DB access).
 *
 * Every audit row stores:
 *   seq        - position inside its chain (1, 2, 3 ...)
 *   prev_hash  - entry_hash of the previous row (GENESIS_HASH for seq 1)
 *   entry_hash - SHA-256 over prev_hash + all the row's own fields
 *
 * Changing, deleting or inserting any row in the middle breaks every hash after
 * it, which `verifyChain` detects. Rows are scoped to a chain (one per company,
 * plus a 'system' chain for events with no company) so concurrent writers in
 * different companies never contend.
 */
const crypto = require('crypto');

const GENESIS_HASH = '0'.repeat(64);

// Deterministic JSON: object keys sorted recursively, undefined dropped.
function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function normalizeTimestamp(ts) {
  return new Date(ts).toISOString();
}

function computeEntryHash(entry) {
  const canonical = stableStringify({
    chain_id: entry.chain_id,
    seq: Number(entry.seq),
    prev_hash: entry.prev_hash,
    actor_id: entry.actor_id ?? null,
    action: entry.action,
    resource_type: entry.resource_type ?? null,
    resource_id: entry.resource_id ?? null,
    metadata: entry.metadata ?? null,
    ip_address: entry.ip_address ?? null,
    user_agent: entry.user_agent ?? null,
    created_at: normalizeTimestamp(entry.created_at),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Walk rows (any order) of ONE chain and report whether the chain is intact.
 * @returns {{ valid: boolean, checked: number, headHash: string|null, headSeq: number|null, brokenAt?: number, reason?: string }}
 */
function verifyChain(rows) {
  const sorted = [...rows].sort((a, b) => Number(a.seq) - Number(b.seq));
  let prevHash = GENESIS_HASH;
  let expectedSeq = 1;

  for (const row of sorted) {
    if (Number(row.seq) !== expectedSeq) {
      return {
        valid: false,
        checked: expectedSeq - 1,
        headHash: null,
        headSeq: null,
        brokenAt: expectedSeq,
        reason: `Missing entry: expected seq ${expectedSeq} but found ${row.seq} (a row was deleted)`,
      };
    }
    if (row.prev_hash !== prevHash) {
      return {
        valid: false,
        checked: expectedSeq - 1,
        headHash: null,
        headSeq: null,
        brokenAt: row.seq,
        reason: `Entry ${row.seq} does not link to the previous entry (chain was re-ordered or an entry replaced)`,
      };
    }
    if (computeEntryHash(row) !== row.entry_hash) {
      return {
        valid: false,
        checked: expectedSeq - 1,
        headHash: null,
        headSeq: null,
        brokenAt: row.seq,
        reason: `Entry ${row.seq} contents do not match its hash (the row was modified)`,
      };
    }
    prevHash = row.entry_hash;
    expectedSeq += 1;
  }

  return {
    valid: true,
    checked: sorted.length,
    headHash: sorted.length ? prevHash : GENESIS_HASH,
    headSeq: sorted.length ? sorted.length : 0,
  };
}

module.exports = { GENESIS_HASH, stableStringify, computeEntryHash, verifyChain, normalizeTimestamp };
