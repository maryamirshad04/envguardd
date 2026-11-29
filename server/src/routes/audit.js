const express = require('express');
const supabase = require('../config/supabase');
const requireAuth = require('../middleware/auth');
const { requireMember, requireAdmin } = require('../middleware/companyAccess');
const logger = require('../utils/logger');
const { verifyChain } = require('../utils/auditChain');

const router = express.Router();
router.use(requireAuth);

const DEFAULT_PAGE_SIZE = 15;
const MAX_PAGE_SIZE = 100;

function sanitizeForFilter(value) {
  // allow only plain search characters so nothing can alter the PostgREST filter syntax
  return String(value).replace(/[^\p{L}\p{N}@._\- ]/gu, '').slice(0, 100);
}

// GET /api/audit/:companySlug?page=1&pageSize=15&q=...&action=SECRET
router.get('/:companySlug', requireMember, requireAdmin, async (req, res) => {
  const companyId = req.companyId;

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(
    MAX_PAGE_SIZE,
    Math.max(1, parseInt(req.query.pageSize, 10) || DEFAULT_PAGE_SIZE)
  );
  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  const rawQ = (req.query.q || '').trim();
  const q = sanitizeForFilter(rawQ);
  const action = sanitizeForFilter((req.query.action || '').trim());

  logger.info({ userId: req.user.userId, companyId, page, pageSize, q, action }, 'Fetching audit logs');

  let actorIds = [];
  if (q) {
    const { data: matchingUsers, error: userErr } = await supabase
      .from('users')
      .select('id')
      .ilike('email', `%${q}%`);
    if (userErr) {
      logger.error({ companyId, error: userErr.message }, 'Failed to resolve actor search');
      return res.status(500).json({ error: userErr.message });
    }
    actorIds = (matchingUsers || []).map((u) => u.id);
  }

  let query = supabase
    .from('audit_logs')
    .select('*, actor:users!actor_id(email)', { count: 'exact' })
    .or(`resource_id.eq.${companyId},metadata->>companyId.eq.${companyId}`);

  if (action && action !== 'all') {
    query = query.ilike('action', `${action}%`);
  }

  if (q) {
    const orParts = [`action.ilike.%${q}%`, `resource_type.ilike.%${q}%`];
    if (actorIds.length > 0) {
      orParts.push(`actor_id.in.(${actorIds.join(',')})`);
    }
    query = query.or(orParts.join(','));
  }

  query = query.order('created_at', { ascending: false }).range(from, to);

  const { data: logs, error, count } = await query;

  if (error) {
    logger.error({ companyId, error: error.message }, 'Failed to fetch audit logs');
    return res.status(500).json({ error: error.message });
  }

  res.json({
    logs,
    pagination: {
      page,
      pageSize,
      total: count ?? 0,
      totalPages: Math.max(1, Math.ceil((count ?? 0) / pageSize)),
    },
  });
});

// GET /api/audit/:companySlug/chain?after=0&limit=500  -> raw entries so a client can
// recompute every hash itself (the CLI does this; it does not have to trust the server's verdict)
router.get('/:companySlug/chain', requireMember, requireAdmin, async (req, res) => {
  const after = Math.max(0, parseInt(req.query.after, 10) || 0);
  const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 500));
  const { data, error } = await supabase
    .from('audit_logs')
    .select('chain_id, seq, prev_hash, entry_hash, actor_id, action, resource_type, resource_id, metadata, ip_address, user_agent, created_at')
    .eq('chain_id', String(req.companyId))
    .gt('seq', after)
    .order('seq', { ascending: true })
    .limit(limit);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ entries: data, hasMore: data.length === limit });
});

// GET /api/audit/:companySlug/verify  -> recompute the whole hash chain
router.get('/:companySlug/verify', requireMember, requireAdmin, async (req, res) => {
  const chainId = String(req.companyId);
  const PAGE = 1000;
  const rows = [];

  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('audit_logs')
      .select('*')
      .eq('chain_id', chainId)
      .order('seq', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) {
      logger.error({ chainId, error: error.message }, 'Failed to load audit chain');
      return res.status(500).json({ error: error.message });
    }
    rows.push(...data);
    if (data.length < PAGE) break;
  }

  const result = verifyChain(rows);
  logger.info({ chainId, valid: result.valid, checked: result.checked }, 'Audit chain verified');
  res.json({ chainId, ...result });
});

module.exports = router;
