/**
 * End-to-end test of the EnvGuard hardening features against the REAL Express app,
 * using an in-memory fake database. Each `describe` maps to one threat from the proposal.
 */
const mockDb = { current: null };
jest.mock('../../src/config/supabase', () => ({
  from: (...a) => mockDb.current.from(...a),
}));
jest.mock('../../src/config/mailjet', () => ({
  sendPasswordResetEmail: jest.fn(),
  sendVerificationEmail: jest.fn(),
  sendInviteEmail: jest.fn(),
}));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { createFakeSupabase } = require('../helpers/fakeSupabase');
const { verifyChain } = require('../../src/utils/auditChain');

const USER = '11111111-1111-4111-8111-111111111111';
const COMPANY = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const ENV_DEV = '44444444-4444-4444-8444-444444444444';
const ENV_PROD = '55555555-5555-4555-8555-555555555555';
const BASE = `/api/companies/acme/projects/web/environments`;

let app;
let cookie;

function seed() {
  return createFakeSupabase({
    users: [{ id: USER, email: 'a@acme.test', password_hash: bcrypt.hashSync('correct-horse', 4), two_factor_enabled: false }],
    companies: [{ id: COMPANY, slug: 'acme', name: 'Acme' }],
    company_members: [{ company_id: COMPANY, user_id: USER, role: 'admin' }],
    projects: [{ id: PROJECT, company_id: COMPANY, slug: 'web', name: 'Web' }],
    environments: [
      { id: ENV_DEV, project_id: PROJECT, name: 'development', is_protected: false },
      { id: ENV_PROD, project_id: PROJECT, name: 'production', is_protected: true },
    ],
    passkeys: [],
  });
}

async function stepUp() {
  const res = await request(app).post('/api/auth/step-up/password').set('Cookie', cookie).send({ password: 'correct-horse' });
  expect(res.status).toBe(200);
  return res.body.stepUpToken;
}

beforeEach(() => {
  process.env.JWT_SECRET = 'integration-secret';
  process.env.ENCRYPTION_KEY = 'a'.repeat(64);
  process.env.CLIENT_URL = 'http://localhost:3000';
  delete process.env.ANOMALY_SERVICE_URL;
  mockDb.current = seed();
  jest.resetModules();
  app = require('../../src/app');
  cookie = `token=${jwt.sign({ userId: USER, email: 'a@acme.test' }, 'integration-secret')}`;
});

const db = () => mockDb.current._tables;

describe('Threat: database leak (envelope encryption)', () => {
  it('stores only ciphertext, wrapped per-environment keys, never plaintext', async () => {
    const res = await request(app).post(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie).send({ key: 'DB_URL', value: 'postgres://hunter2' });
    expect(res.status).toBe(201);

    const dump = JSON.stringify(db());
    expect(dump).not.toContain('hunter2');
    expect(db().env_variables[0].value_encrypted).toMatch(/^v2:1:/);
    expect(db().environment_keys).toHaveLength(1);
    expect(db().environment_keys[0].wrapped_dek).toBeTruthy();
  });

  it('gives each environment a different data key', async () => {
    await request(app).post(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie).send({ key: 'A', value: '1' });
    const token = await stepUp();
    await request(app).post(`${BASE}/${ENV_PROD}/variables`).set('Cookie', cookie).set('X-Step-Up-Token', token).send({ key: 'A', value: '1' });
    const [k1, k2] = db().environment_keys;
    expect(k1.wrapped_dek).not.toBe(k2.wrapped_dek);
  });
});

describe('Threat: stolen session (step-up authentication)', () => {
  beforeEach(async () => {
    const token = await stepUp();
    await request(app).post(`${BASE}/${ENV_PROD}/variables`).set('Cookie', cookie).set('X-Step-Up-Token', token).send({ key: 'STRIPE_KEY', value: 'sk_live_123' });
  });

  it('blocks reading a protected environment with the session cookie alone', async () => {
    const res = await request(app).get(`${BASE}/${ENV_PROD}/variables`).set('Cookie', cookie);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'STEP_UP_REQUIRED', reason: 'protected_environment' });
    expect(JSON.stringify(res.body)).not.toContain('sk_live');
  });

  it('allows it after re-authenticating, and writes down that it happened', async () => {
    await request(app).get(`${BASE}/${ENV_PROD}/variables`).set('Cookie', cookie); // blocked first
    const token = await stepUp();
    const res = await request(app).get(`${BASE}/${ENV_PROD}/variables`).set('Cookie', cookie).set('X-Step-Up-Token', token);
    expect(res.status).toBe(200);
    expect(res.body.variables[0]).toMatchObject({ key: 'STRIPE_KEY', value: 'sk_live_123' });
    const actions = db().audit_logs.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['STEP_UP_SUCCESS', 'STEP_UP_REQUIRED', 'SECRET_LISTED']));
  });

  it('rejects a wrong password and records the failure', async () => {
    const res = await request(app).post('/api/auth/step-up/password').set('Cookie', cookie).send({ password: 'nope' });
    expect(res.status).toBe(401);
    expect(db().audit_logs.some((r) => r.action === 'STEP_UP_FAILED')).toBe(true);
  });

  it('does not gate normal (unprotected) environments', async () => {
    const res = await request(app).get(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie);
    expect(res.status).toBe(200);
  });
});

describe('Threat: key compromise (rotation from the CLI/API)', () => {
  it('re-encrypts under a new key, keeps values readable, destroys the old key', async () => {
    await request(app).post(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie).send({ key: 'A', value: 'alpha' });
    const before = db().env_variables[0].value_encrypted;

    const blocked = await request(app).post(`${BASE}/${ENV_DEV}/rotate-key`).set('Cookie', cookie);
    expect(blocked.status).toBe(403); // rotation always needs step-up

    const token = await stepUp();
    const res = await request(app).post(`${BASE}/${ENV_DEV}/rotate-key`).set('Cookie', cookie).set('X-Step-Up-Token', token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ oldVersion: 1, newVersion: 2, reencrypted: 1 });

    expect(db().env_variables[0].value_encrypted).not.toBe(before);
    expect(db().env_variables[0].value_encrypted).toMatch(/^v2:2:/);
    expect(db().environment_keys.find((k) => k.key_version === 1).wrapped_dek).toBeNull();

    const read = await request(app).get(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie);
    expect(read.body.variables[0].value).toBe('alpha');
    expect(db().audit_logs.some((r) => r.action === 'KEY_ROTATED')).toBe(true);
  });
});

describe('Threat: tampered audit record (hash chain)', () => {
  it('builds a valid chain, and detects edits and deletions', async () => {
    for (const k of ['A', 'B', 'C']) {
      await request(app).post(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie).send({ key: k, value: 'v' });
    }
    const rows = () => db().audit_logs.filter((r) => r.chain_id === COMPANY);
    expect(rows().length).toBeGreaterThanOrEqual(3);
    expect(verifyChain(rows()).valid).toBe(true);

    const apiVerify = await request(app).get('/api/audit/acme/verify').set('Cookie', cookie);
    expect(apiVerify.body.valid).toBe(true);

    // attacker with raw DB access edits who did what
    db().audit_logs.find((r) => r.seq === 2).metadata.key = 'COVERED_UP';
    const tampered = await request(app).get('/api/audit/acme/verify').set('Cookie', cookie);
    expect(tampered.body.valid).toBe(false);
    expect(tampered.body.brokenAt).toBe(2);

  });

  it('detects a silently deleted row', async () => {
    for (const k of ['A', 'B', 'C']) {
      await request(app).post(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie).send({ key: k, value: 'v' });
    }
    db().audit_logs.splice(db().audit_logs.findIndex((r) => r.seq === 2), 1);
    const res = await request(app).get('/api/audit/acme/verify').set('Cookie', cookie);
    expect(res.body.valid).toBe(false);
    expect(res.body.reason).toMatch(/deleted/);
  });

  it('exposes the raw chain so the CLI can verify without trusting the server', async () => {
    await request(app).post(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie).send({ key: 'A', value: 'v' });
    const res = await request(app).get('/api/audit/acme/chain?after=0').set('Cookie', cookie);
    expect(res.status).toBe(200);
    // This is exactly what the CLI does with the response:
    const cliVerify = require('../../../cli/src/auditChain').verifyChain;
    expect(cliVerify(res.body.entries).valid).toBe(true);
  });

  it('refuses writes that would rewrite history (append-only)', async () => {
    await request(app).post(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie).send({ key: 'A', value: 'v' });
    const supabase = require('../../src/config/supabase');
    const upd = await supabase.from('audit_logs').update({ action: 'NOTHING_HAPPENED' }).eq('chain_id', COMPANY);
    expect(upd.error.message).toMatch(/append-only/);
  });
});

describe('Threat: anomalous behaviour (Isolation Forest -> step-up)', () => {
  it('flags a suspicious read, then demands step-up even on a normal environment', async () => {
    process.env.ANOMALY_SERVICE_URL = 'http://anomaly.test';
    const calls = [];
    global.fetch = jest.fn(async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      return {
        ok: true,
        json: async () => ({ is_anomalous: true, risk_score: 91.2, anomaly_score: 0.2, contributing_factors: ['High-velocity secret reading burst'] }),
      };
    });

    await request(app).post(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie).send({ key: 'A', value: 'topsecret' });
    await request(app).get(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie);
    await new Promise((r) => setTimeout(r, 50)); // scoring is fire-and-forget

    // the model only ever receives metadata
    expect(calls.length).toBeGreaterThan(0);
    expect(JSON.stringify(calls)).not.toContain('topsecret');
    expect(calls[0].event).toMatchObject({ user_id: USER, event_type: expect.any(String), environment: 'development' });

    expect(db().anomaly_flags.length).toBeGreaterThan(0);
    expect(db().audit_logs.some((r) => r.action === 'ANOMALY_FLAGGED')).toBe(true);

    const blocked = await request(app).get(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie);
    expect(blocked.status).toBe(403);
    expect(blocked.body.reason).toBe('anomaly_detected');

    // successful step-up clears the flag
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ is_anomalous: false, risk_score: 5 }) }));
    const token = await stepUp();
    const ok = await request(app).get(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie).set('X-Step-Up-Token', token);
    expect(ok.status).toBe(200);
    expect(db().anomaly_flags.every((f) => f.resolved_at)).toBe(true);
  });

  it('fails open (and keeps working) when the anomaly service is down', async () => {
    process.env.ANOMALY_SERVICE_URL = 'http://anomaly.test';
    global.fetch = jest.fn(async () => { throw new Error('ECONNREFUSED'); });
    const res = await request(app).post(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie).send({ key: 'A', value: 'v' });
    expect(res.status).toBe(201);
  });
});

describe('Threat: one-time share links', () => {
  it('stores ciphertext only and can be opened exactly once', async () => {
    await request(app).post(`${BASE}/${ENV_DEV}/variables`).set('Cookie', cookie).send({ key: 'A', value: 'v' });
    const create = await request(app).post('/api/share').set('Cookie', cookie).send({
      companyId: 'acme', projectId: 'web', environmentId: ENV_DEV, expiryMinutes: 30,
      e2e: { iv: 'aXY', ciphertext: 'Y3Q' },
    });
    expect(create.status).toBe(201);
    expect(create.body.url).toBeUndefined(); // the browser builds the URL, key stays in #fragment

    const first = await request(app).get(`/api/share/${create.body.token}`);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ e2e: true, iv: 'aXY', ciphertext: 'Y3Q' });

    const second = await request(app).get(`/api/share/${create.body.token}`);
    expect(second.status).toBe(410);
    expect(db().shared_links[0].encrypted_data).toBe('e2e:consumed');
  });
});
