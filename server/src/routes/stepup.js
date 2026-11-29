const express = require('express');
const bcrypt = require('bcrypt');
const { authenticator } = require('otplib');
const {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');
const { isoBase64URL } = require('@simplewebauthn/server/helpers');
const supabase = require('../config/supabase');
const requireAuth = require('../middleware/auth');
const logger = require('../utils/logger');
const { logAuditEvent } = require('../utils/audit');
const { issueStepUpToken, STEP_UP_TTL_SECONDS } = require('../utils/stepUp');
const { STEP_UP_SUCCESS, STEP_UP_FAILED } = require('../constants/auditActions');

const router = express.Router();
router.use(requireAuth);

const RP_ID = process.env.PASSKEY_RP_ID || 'localhost';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

async function fail(req, res, method, message) {
  await logAuditEvent({
    actorId: req.user.userId,
    action: STEP_UP_FAILED,
    resourceType: 'user',
    resourceId: req.user.userId,
    metadata: { method, status: 'STEP_UP_FAILED' },
    req,
  });
  return res.status(401).json({ error: message });
}

async function succeed(req, res, method) {
  const stepUpToken = issueStepUpToken(req.user.userId, method);
  try {
    await require('../utils/anomaly').resolveFlags(req.user.userId);
  } catch (e) {
    logger.debug({ error: e.message }, 'Could not resolve anomaly flags');
  }
  await logAuditEvent({
    actorId: req.user.userId,
    action: STEP_UP_SUCCESS,
    resourceType: 'user',
    resourceId: req.user.userId,
    metadata: { method },
    req,
  });
  res.json({ stepUpToken, expiresIn: STEP_UP_TTL_SECONDS, method });
}

async function getUser(userId) {
  const { data } = await supabase
    .from('users')
    .select('id, password_hash, two_factor_enabled, two_factor_secret')
    .eq('id', userId)
    .single();
  return data;
}

// GET /api/auth/step-up/methods  -> which methods this account can use
router.get('/methods', async (req, res) => {
  const user = await getUser(req.user.userId);
  const { data: passkeys } = await supabase.from('passkeys').select('id').eq('user_id', req.user.userId);
  res.json({
    passkey: (passkeys || []).length > 0,
    totp: !!(user?.two_factor_enabled && user?.two_factor_secret),
    password: !!user?.password_hash,
  });
});

router.post('/password', async (req, res) => {
  const { password } = req.body;
  if (!password) return res.status(400).json({ error: 'Password is required' });
  const user = await getUser(req.user.userId);
  if (!user?.password_hash) return res.status(400).json({ error: 'This account has no password set' });
  const ok = await bcrypt.compare(String(password), user.password_hash);
  if (!ok) return fail(req, res, 'password', 'Incorrect password');
  return succeed(req, res, 'password');
});

router.post('/totp', async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'Code is required' });
  const user = await getUser(req.user.userId);
  if (!user?.two_factor_enabled || !user.two_factor_secret) {
    return res.status(400).json({ error: 'Two-factor authentication is not enabled' });
  }
  const ok = authenticator.verify({ token: String(code).trim(), secret: user.two_factor_secret });
  if (!ok) return fail(req, res, 'totp', 'Invalid code');
  return succeed(req, res, 'totp');
});

router.post('/passkey/options', async (req, res) => {
  const { data: passkeys } = await supabase
    .from('passkeys')
    .select('credential_id, transports')
    .eq('user_id', req.user.userId);
  if (!passkeys?.length) return res.status(400).json({ error: 'No passkey registered' });

  const options = await generateAuthenticationOptions({
    rpID: RP_ID,
    userVerification: 'required',
    allowCredentials: passkeys.map((p) => ({ id: p.credential_id, transports: p.transports || undefined })),
  });

  const { error } = await supabase.from('webauthn_challenges').insert({
    challenge: options.challenge,
    user_id: req.user.userId,
    purpose: 'authentication',
    expires_at: new Date(Date.now() + CHALLENGE_TTL_MS).toISOString(),
  });
  if (error) return res.status(500).json({ error: 'Could not start passkey verification' });
  res.json(options);
});

router.post('/passkey/verify', async (req, res) => {
  const { response } = req.body;
  if (!response?.id) return res.status(400).json({ error: 'Missing passkey response' });

  let clientChallenge;
  try {
    clientChallenge = JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url').toString('utf8')).challenge;
  } catch {
    return res.status(400).json({ error: 'Invalid passkey response' });
  }

  const { data: pending } = await supabase
    .from('webauthn_challenges')
    .select('id, expires_at, user_id')
    .eq('challenge', clientChallenge)
    .eq('purpose', 'authentication')
    .single();
  if (!pending || pending.user_id !== req.user.userId) {
    return res.status(400).json({ error: 'Verification session expired. Please try again.' });
  }
  await supabase.from('webauthn_challenges').delete().eq('id', pending.id);
  if (new Date(pending.expires_at) < new Date()) {
    return res.status(400).json({ error: 'Verification session expired. Please try again.' });
  }

  const { data: passkey } = await supabase
    .from('passkeys')
    .select('id, user_id, credential_id, public_key, counter, transports')
    .eq('credential_id', response.id)
    .eq('user_id', req.user.userId)
    .single();
  if (!passkey) return fail(req, res, 'passkey', 'Passkey not recognized');

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: clientChallenge,
      expectedOrigin: process.env.CLIENT_URL,
      expectedRPID: RP_ID,
      requireUserVerification: true,
      credential: {
        id: passkey.credential_id,
        publicKey: isoBase64URL.toBuffer(passkey.public_key),
        counter: passkey.counter,
        transports: passkey.transports || undefined,
      },
    });
  } catch (err) {
    logger.warn({ userId: req.user.userId, error: err.message }, 'Step-up passkey verification failed');
    return fail(req, res, 'passkey', 'Could not verify passkey');
  }
  if (!verification.verified) return fail(req, res, 'passkey', 'Passkey verification failed');

  await supabase
    .from('passkeys')
    .update({ counter: verification.authenticationInfo.newCounter, last_used_at: new Date().toISOString() })
    .eq('id', passkey.id);
  return succeed(req, res, 'passkey');
});

module.exports = router;
