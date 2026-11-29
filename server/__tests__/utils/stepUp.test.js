jest.mock('../../src/utils/audit', () => ({ logAuditEvent: jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/utils/anomaly', () => ({ isFlagged: jest.fn().mockResolvedValue(false) }));

const jwt = require('jsonwebtoken');
const { enforceStepUp, issueStepUpToken, hasValidStepUp } = require('../../src/utils/stepUp');
const anomaly = require('../../src/utils/anomaly');

function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}
const req = (headers = {}) => ({ user: { userId: 'u1' }, headers, ip: '1.1.1.1' });

beforeEach(() => {
  process.env.JWT_SECRET = 'test-secret';
  anomaly.isFlagged.mockResolvedValue(false);
});

describe('step-up authentication', () => {
  it('lets normal environments through', async () => {
    const res = mockRes();
    expect(await enforceStepUp(req(), res, { env: { is_protected: false }, action: 'view' })).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('blocks a protected environment without a token (stolen-session scenario)', async () => {
    const res = mockRes();
    expect(await enforceStepUp(req(), res, { env: { id: 'e', name: 'production', is_protected: true }, action: 'view' })).toBe(true);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0]).toMatchObject({ code: 'STEP_UP_REQUIRED', reason: 'protected_environment' });
  });

  it('allows a protected environment with a valid step-up token', async () => {
    const token = issueStepUpToken('u1', 'password');
    const res = mockRes();
    expect(await enforceStepUp(req({ 'x-step-up-token': token }), res, { env: { is_protected: true }, action: 'view' })).toBe(false);
  });

  it('rejects a token issued for a different user', async () => {
    const token = issueStepUpToken('someone-else', 'password');
    expect(hasValidStepUp(req({ 'x-step-up-token': token }))).toBe(false);
  });

  it('rejects an expired token', () => {
    const token = jwt.sign({ userId: 'u1', purpose: 'step-up' }, 'test-secret', { expiresIn: -10 });
    expect(hasValidStepUp(req({ 'x-step-up-token': token }))).toBe(false);
  });

  it('rejects a normal session token used as a step-up token', () => {
    const token = jwt.sign({ userId: 'u1' }, 'test-secret', { expiresIn: '1h' });
    expect(hasValidStepUp(req({ 'x-step-up-token': token }))).toBe(false);
  });

  it('requires step-up on an ordinary environment when the user is anomaly-flagged', async () => {
    anomaly.isFlagged.mockResolvedValue(true);
    const res = mockRes();
    expect(await enforceStepUp(req(), res, { env: { is_protected: false }, action: 'view' })).toBe(true);
    expect(res.json.mock.calls[0][0].reason).toBe('anomaly_detected');
  });

  it('always requires step-up for sensitive actions like key rotation', async () => {
    const res = mockRes();
    expect(await enforceStepUp(req(), res, { env: { is_protected: false }, action: 'rotate_key', always: true })).toBe(true);
  });
});
