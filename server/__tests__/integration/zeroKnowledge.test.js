/**
 * Zero-knowledge vault, server side: the server must be BLIND.
 * (The browser-side cryptography is tested in client/__tests__/lib/vault.test.js.)
 */
const mockDb = { current: null };
jest.mock('../../src/config/supabase', () => ({ from: (...a) => mockDb.current.from(...a) }));
jest.mock('../../src/config/mailjet', () => ({ sendPasswordResetEmail: jest.fn(), sendVerificationEmail: jest.fn(), sendInviteEmail: jest.fn() }));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { createFakeSupabase } = require('../helpers/fakeSupabase');

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '66666666-6666-4666-8666-666666666666';
const COMPANY = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const BASE = '/api/companies/acme/projects/web/environments';
const B64 = 'AAAAAAAAAAAAAAAA';
const WRAPPED_DEK = `${B64}.${B64}`;
const ct = (v = 1) => `zk1:${v}:${B64}:${B64}`;

let app, owner, other, stepToken;

function seed() {
  return createFakeSupabase({
    users: [
      { id: OWNER, email: 'o@acme.test', password_hash: bcrypt.hashSync('pw-12345678', 4) },
      { id: OTHER, email: 'm@acme.test', password_hash: bcrypt.hashSync('pw-12345678', 4) },
    ],
    companies: [{ id: COMPANY, slug: 'acme', name: 'Acme' }],
    company_members: [
      { company_id: COMPANY, user_id: OWNER, role: 'admin' },
      { company_id: COMPANY, user_id: OTHER, role: 'member' },
    ],
    projects: [{ id: PROJECT, company_id: COMPANY, slug: 'web', name: 'Web' }],
    environments: [],
    passkeys: [],
  });
}
const db = () => mockDb.current._tables;
const tokenFor = (id) => `token=${jwt.sign({ userId: id, email: 'x@y.z' }, 'zk-secret')}`;

async function setupVault() {
  const s = await request(app).post('/api/auth/step-up/password').set('Cookie', owner).send({ password: 'pw-12345678' });
  stepToken = s.body.stepUpToken;
  return request(app).post('/api/vault/setup').set('Cookie', owner).set('X-Step-Up-Token', stepToken)
    .send({ kind: 'password', kdfSalt: B64, kdfIterations: 600000, wrappedVaultKey: WRAPPED_DEK });
}
async function createZkEnv(name = 'secrets') {
  return request(app).post(BASE).set('Cookie', owner).set('X-Step-Up-Token', stepToken)
    .send({ name, zero_knowledge: true, wrappedDek: WRAPPED_DEK });
}

beforeEach(() => {
  process.env.JWT_SECRET = 'zk-secret';
  process.env.ENCRYPTION_KEY = 'c'.repeat(64);
  process.env.CLIENT_URL = 'http://localhost:3000';
  delete process.env.ANOMALY_SERVICE_URL;
  mockDb.current = seed();
  jest.resetModules();
  app = require('../../src/app');
  owner = tokenFor(OWNER);
  other = tokenFor(OTHER);
});

describe('vault setup', () => {
  it('requires step-up, then stores only wrapped material', async () => {
    const blocked = await request(app).post('/api/vault/setup').set('Cookie', owner)
      .send({ kind: 'password', kdfSalt: B64, kdfIterations: 600000, wrappedVaultKey: WRAPPED_DEK });
    expect(blocked.status).toBe(403);

    const ok = await setupVault();
    expect(ok.status).toBe(201);
    const row = db().vault_keys[0];
    expect(row.wrapped_vault_key).toBe(WRAPPED_DEK); // wrapped only; no raw vault key or password column exists
    expect(Object.keys(row)).not.toEqual(expect.arrayContaining(['password', 'vault_key', 'raw_key']));
    expect(db().audit_logs.find((r) => r.action === 'VAULT_CREATED').metadata).toEqual({ kind: 'password' });
  });

  it('rejects weak KDF settings and a second vault', async () => {
    const s = await request(app).post('/api/auth/step-up/password').set('Cookie', owner).send({ password: 'pw-12345678' });
    const weak = await request(app).post('/api/vault/setup').set('Cookie', owner).set('X-Step-Up-Token', s.body.stepUpToken)
      .send({ kind: 'password', kdfSalt: B64, kdfIterations: 1000, wrappedVaultKey: WRAPPED_DEK });
    expect(weak.status).toBe(400);
    await setupVault();
    expect((await setupVault()).status).toBe(409);
  });
});

describe('zero-knowledge environments', () => {
  it('cannot be created before a vault exists', async () => {
    const s = await request(app).post('/api/auth/step-up/password').set('Cookie', owner).send({ password: 'pw-12345678' });
    stepToken = s.body.stepUpToken;
    expect((await createZkEnv()).status).toBe(400);
  });

  it('stores only wrapped keys and ciphertext - the server never sees plaintext', async () => {
    await setupVault();
    const env = (await createZkEnv()).body.environment;
    expect(env.is_zero_knowledge).toBe(true);
    expect(db().zk_environment_keys[0].wrapped_dek).toBe(WRAPPED_DEK);

    const w = await request(app).post(`${BASE}/${env.id}/variables`).set('Cookie', owner).set('X-Step-Up-Token', stepToken)
      .send({ key: 'API_KEY', value: ct(), is_secret: true });
    expect(w.status).toBe(201);
    expect(db().env_variables[0].value_encrypted).toBe(ct());
  });

  it('REFUSES plaintext writes (a compromised/buggy client cannot leak secrets to the server)', async () => {
    await setupVault();
    const env = (await createZkEnv()).body.environment;
    const w = await request(app).post(`${BASE}/${env.id}/variables`).set('Cookie', owner).set('X-Step-Up-Token', stepToken)
      .send({ key: 'API_KEY', value: 'sk_live_plaintext' });
    expect(w.status).toBe(400);
    expect(JSON.stringify(db())).not.toContain('sk_live_plaintext');

    const bulk = await request(app).post(`${BASE}/${env.id}/variables/bulk`).set('Cookie', owner).set('X-Step-Up-Token', stepToken)
      .send({ variables: [{ key: 'A', value: 'plain' }] });
    expect(bulk.status).toBe(400);
  });

  it('returns ciphertext + wrapped keys to the owner, and nothing to other members', async () => {
    await setupVault();
    const env = (await createZkEnv()).body.environment;
    await request(app).post(`${BASE}/${env.id}/variables`).set('Cookie', owner).set('X-Step-Up-Token', stepToken)
      .send({ key: 'API_KEY', value: ct() });

    const mine = await request(app).get(`${BASE}/${env.id}/variables`).set('Cookie', owner).set('X-Step-Up-Token', stepToken);
    expect(mine.status).toBe(200);
    expect(mine.body.variables[0].value).toBe(ct());
    expect(mine.body.zk.owner).toBe(true);
    expect(mine.body.zk.keys[0].wrapped_dek).toBe(WRAPPED_DEK);

    const s2 = await request(app).post('/api/auth/step-up/password').set('Cookie', other).send({ password: 'pw-12345678' });
    const theirs = await request(app).get(`${BASE}/${env.id}/variables`).set('Cookie', other).set('X-Step-Up-Token', s2.body.stepUpToken);
    expect(theirs.body.variables[0].value).toBeNull();
    expect(theirs.body.variables[0].locked).toBe(true);
    expect(theirs.body.zk.keys).toEqual([]);

    const write = await request(app).post(`${BASE}/${env.id}/variables`).set('Cookie', other).set('X-Step-Up-Token', s2.body.stepUpToken)
      .send({ key: 'X', value: ct() });
    expect(write.status).toBe(403);
  });

  it('is excluded from every server-side feature that would need plaintext', async () => {
    await setupVault();
    const env = (await createZkEnv('zk')).body.environment;
    const dev = (await request(app).post(BASE).set('Cookie', owner).send({ name: 'development' })).body.environment;

    const cmp = await request(app).get(`/api/companies/acme/projects/web/compare?source=${env.id}&target=${dev.id}`).set('Cookie', owner).set('X-Step-Up-Token', stepToken);
    expect(cmp.status).toBe(400);
    const sync = await request(app).post('/api/companies/acme/projects/web/compare/sync').set('Cookie', owner).set('X-Step-Up-Token', stepToken)
      .send({ sourceEnvId: dev.id, targetEnvId: env.id, keys: ['A'] });
    expect(sync.status).toBe(400);
    const rot = await request(app).post(`${BASE}/${env.id}/rotate-key`).set('Cookie', owner).set('X-Step-Up-Token', stepToken);
    expect(rot.status).toBe(400);
    const share = await request(app).post('/api/share').set('Cookie', owner).set('X-Step-Up-Token', stepToken)
      .send({ companyId: 'acme', projectId: 'web', environmentId: env.id, expiryMinutes: 10 });
    expect(share.status).toBe(400);
  });

  it('rotates keys client-side: server swaps ciphertext and destroys the old wrapped key', async () => {
    await setupVault();
    const env = (await createZkEnv()).body.environment;
    const v = (await request(app).post(`${BASE}/${env.id}/variables`).set('Cookie', owner).set('X-Step-Up-Token', stepToken)
      .send({ key: 'A', value: ct(1) })).body.variable;

    const bad = await request(app).post(`${BASE}/${env.id}/zk-rotate`).set('Cookie', owner).set('X-Step-Up-Token', stepToken)
      .send({ wrappedDek: WRAPPED_DEK, variables: [{ id: v.id, value: ct(1) }] }); // wrong version
    expect(bad.status).toBe(400);

    const ok = await request(app).post(`${BASE}/${env.id}/zk-rotate`).set('Cookie', owner).set('X-Step-Up-Token', stepToken)
      .send({ wrappedDek: `${B64}.BBBB`, variables: [{ id: v.id, value: ct(2) }] });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ oldVersion: 1, newVersion: 2, reencrypted: 1 });
    expect(db().env_variables[0].value_encrypted).toBe(ct(2));
    expect(db().zk_environment_keys.find((k) => k.key_version === 1).wrapped_dek).toBeNull();
    expect(db().zk_environment_keys.find((k) => k.key_version === 2).is_active).toBe(true);
  });

  it('even if asked, the server-side decrypt path throws for zk values', async () => {
    const { decryptForEnv } = require('../../src/utils/envelope');
    await expect(decryptForEnv('any-env', ct())).rejects.toThrow(/Zero-knowledge/);
  });
});
