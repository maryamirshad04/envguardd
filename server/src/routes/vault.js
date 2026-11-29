/**
 * Zero-knowledge vault (server side = blind storage).
 *
 * The browser generates a random Vault Key (VK) and wraps it (AES-GCM) under a Key-Encryption
 * Key derived either from the user's WebAuthn passkey (PRF extension, hardware-bound) or, as a
 * clearly-labelled fallback, from a password (PBKDF2). We store ONLY the wrapped VK plus public
 * derivation parameters. Without the user's authenticator (or password) nobody - including us
 * and anyone who steals the database - can unwrap it.
 */
const express = require('express');
const supabase = require('../config/supabase');
const requireAuth = require('../middleware/auth');
const logger = require('../utils/logger');
const { logAuditEvent } = require('../utils/audit');
const { enforceStepUp } = require('../utils/stepUp');

const router = express.Router();
router.use(requireAuth);

const B64URL = /^[A-Za-z0-9_-]+$/;
const isWrapped = (v, max = 4096) => typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9_.-]+$/.test(v);
const isB64 = (v, max = 4096) => typeof v === 'string' && v.length > 0 && v.length <= max && B64URL.test(v);

// GET /api/vault/status
router.get('/status', async (req, res) => {
  const { data } = await supabase
    .from('vault_keys')
    .select('kind, credential_id, created_at')
    .eq('user_id', req.user.userId)
    .maybeSingle();
  res.json({ configured: !!data, kind: data?.kind || null, createdAt: data?.created_at || null });
});

// GET /api/vault/passkeys -> credential ids usable for PRF unlock
router.get('/passkeys', async (req, res) => {
  const { data } = await supabase
    .from('passkeys')
    .select('credential_id, transports, name')
    .eq('user_id', req.user.userId);
  res.json({ passkeys: data || [] });
});

// GET /api/vault/material -> what the browser needs to unlock (all of it is useless without the authenticator/password)
router.get('/material', async (req, res) => {
  const { data } = await supabase
    .from('vault_keys')
    .select('kind, credential_id, kdf_salt, kdf_iterations, wrapped_vault_key')
    .eq('user_id', req.user.userId)
    .maybeSingle();
  if (!data) return res.status(404).json({ error: 'Vault not set up' });
  res.json(data);
});

// POST /api/vault/setup  (step-up required)
router.post('/setup', async (req, res) => {
  const { kind, credentialId, kdfSalt, kdfIterations, wrappedVaultKey } = req.body;
  if (!['prf', 'password'].includes(kind)) return res.status(400).json({ error: 'kind must be "prf" or "password"' });
  if (!isB64(kdfSalt, 256) || !isWrapped(wrappedVaultKey)) return res.status(400).json({ error: 'Invalid vault material' });
  if (kind === 'prf' && !isB64(credentialId, 512)) return res.status(400).json({ error: 'credentialId required for passkey vault' });
  if (kind === 'password' && !(Number.isInteger(kdfIterations) && kdfIterations >= 300000 && kdfIterations <= 5000000)) {
    return res.status(400).json({ error: 'kdfIterations too low (min 300000)' });
  }

  if (await enforceStepUp(req, res, { action: 'vault_setup', always: true })) return;

  const { error } = await supabase.from('vault_keys').insert({
    user_id: req.user.userId,
    kind,
    credential_id: kind === 'prf' ? credentialId : null,
    kdf_salt: kdfSalt,
    kdf_iterations: kind === 'password' ? kdfIterations : null,
    wrapped_vault_key: wrappedVaultKey,
  });
  if (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'A vault already exists for this account' });
    logger.error({ userId: req.user.userId, error: error.message }, 'Vault setup failed');
    return res.status(500).json({ error: error.message });
  }

  logAuditEvent({
    actorId: req.user.userId,
    action: 'VAULT_CREATED',
    resourceType: 'user',
    resourceId: req.user.userId,
    metadata: { kind }, // never any key material
    req,
  });
  res.status(201).json({ configured: true, kind });
});

module.exports = router;
