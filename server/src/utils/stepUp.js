/**
 * Step-up authentication.
 *
 * A normal login session is not enough for sensitive actions on protected
 * environments (or when the anomaly detector has flagged the account). The user
 * must re-prove who they are (passkey, TOTP or password) and receives a short-lived
 * step-up token, sent as the `X-Step-Up-Token` header.
 *
 * A stolen session cookie alone therefore cannot read production secrets.
 */
const jwt = require('jsonwebtoken');
const logger = require('./logger');
const { logAuditEvent } = require('./audit');

const STEP_UP_TTL_SECONDS = 5 * 60;
const PURPOSE = 'step-up';

function issueStepUpToken(userId, method) {
  return jwt.sign({ userId, purpose: PURPOSE, method }, process.env.JWT_SECRET, {
    expiresIn: STEP_UP_TTL_SECONDS,
  });
}

function hasValidStepUp(req) {
  const token = req.headers?.['x-step-up-token'];
  if (!token) return false;
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    return payload.purpose === PURPOSE && payload.userId === req.user?.userId;
  } catch {
    return false;
  }
}

/**
 * Decide whether this request needs step-up. Returns true if it already responded (blocked).
 * @param {object} opts
 * @param {object} [opts.env]     environment row (is_protected)
 * @param {string} opts.action    audit/UX label, e.g. 'reveal'
 * @param {boolean} [opts.always] require step-up regardless of protection (e.g. key rotation)
 */
async function enforceStepUp(req, res, { env, action, always = false, companyId }) {
  let reason = null;
  if (always) reason = 'sensitive_action';
  else if (env?.is_protected) reason = 'protected_environment';

  if (!reason) {
    try {
      const { isFlagged } = require('./anomaly');
      if (await isFlagged(req.user.userId)) reason = 'anomaly_detected';
    } catch (e) {
      logger.debug({ error: e.message }, 'Anomaly check unavailable');
    }
  }

  if (!reason) return false;
  if (hasValidStepUp(req)) return false;

  logAuditEvent({
    actorId: req.user.userId,
    action: 'STEP_UP_REQUIRED',
    resourceType: 'environment',
    resourceId: env?.id || null,
    metadata: { reason, attemptedAction: action, environmentName: env?.name, companyId },
    req,
  });

  res.status(403).json({
    error: 'Re-authentication required for this action',
    code: 'STEP_UP_REQUIRED',
    reason,
    action,
    methods: ['passkey', 'totp', 'password'],
  });
  return true;
}

module.exports = { issueStepUpToken, hasValidStepUp, enforceStepUp, STEP_UP_TTL_SECONDS };
