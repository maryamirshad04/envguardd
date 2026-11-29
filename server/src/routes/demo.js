/**
 * DEMO ONLY (enabled with DEMO_MODE=true): injects a fake "attacker burst" for the logged-in
 * user into the REAL anomaly pipeline: real model, real flag, real audit entry, real step-up.
 * Lets you show the AI protection live without waiting for a real attack.
 */
const express = require('express');
const requireAuth = require('../middleware/auth');
const { analyse } = require('../utils/anomaly');

const router = express.Router();
router.use(requireAuth);

router.post('/simulate-attack', async (req, res) => {
  const userId = req.user.userId;
  const companyId = req.body.companyId || null;
  const now = new Date();
  const mk = (minsAgo, ip) => ({
    user_id: userId,
    timestamp: new Date(now.getTime() - minsAgo * 60000).toISOString(),
    event_type: 'secret_read',
    environment: 'production',
    ip_address: ip,
    status: 'SUCCESS',
  });
  // 8 production reads in 8 minutes from 8 different IPs, then the current one
  const recent = Array.from({ length: 8 }, (_, i) => mk(9 - i, `203.0.113.${i + 1}`));
  const row = {
    actor_id: userId,
    action: 'SECRET_LISTED',
    created_at: now.toISOString(),
    ip_address: '198.51.100.99',
    chain_id: companyId || 'system',
    seq: null,
    metadata: { environmentName: 'production', companyId },
  };
  const profile = { prod_ratio: 0.03, mean_daily: 6, std_daily: 2 };
  try {
    const result = await analyse(row, { recent, userProfile: profile });
    res.json({
      simulated: '8 production reads in 8 minutes from 8 different IP addresses',
      is_anomalous: result?.is_anomalous ?? null,
      risk_score: result?.risk_score ?? null,
      factors: result?.contributing_factors ?? [],
      note: result ? 'Account flagged: next sensitive action will require step-up.' : 'AI service not reachable (set ANOMALY_SERVICE_URL).',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
