// In-memory fake of the tiny slice of supabase-js that envelope.js uses.
const mockTables = { environment_keys: [], env_variables: [] };

function mockQuery(table) {
  let rows = mockTables[table];
  let op = 'select';
  let patch = null;
  let insertRow = null;
  const filters = [];
  let orderBy = null;
  let lim = null;

  const api = {
    select: () => api,
    insert: (row) => { op = 'insert'; insertRow = row; return api; },
    update: (p) => { op = 'update'; patch = p; return api; },
    eq: (col, val) => { filters.push((r) => r[col] === val); return api; },
    order: (col, { ascending }) => { orderBy = { col, ascending }; return api; },
    limit: (n) => { lim = n; return api; },
    then: (resolve) => {
      let matched = rows.filter((r) => filters.every((f) => f(r)));
      if (op === 'insert') {
        if (table === 'environment_keys' && rows.some((r) => r.environment_id === insertRow.environment_id && r.key_version === insertRow.key_version)) {
          return resolve({ data: null, error: { message: 'duplicate' } });
        }
        rows.push({ ...insertRow });
        return resolve({ data: null, error: null });
      }
      if (op === 'update') {
        matched.forEach((r) => Object.assign(r, patch));
        return resolve({ data: null, error: null });
      }
      if (orderBy) matched = [...matched].sort((a, b) => (orderBy.ascending ? 1 : -1) * (a[orderBy.col] - b[orderBy.col]));
      if (lim) matched = matched.slice(0, lim);
      return resolve({ data: matched.map((r) => ({ ...r })), error: null });
    },
  };
  return api;
}

jest.mock('../../src/config/supabase', () => ({ from: (t) => mockQuery(t) }));

const envelope = require('../../src/utils/envelope');

const ENV_A = 'env-a';
const ENV_B = 'env-b';

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  mockTables.environment_keys.length = 0;
  mockTables.env_variables.length = 0;
  envelope._internal.clearCache(ENV_A);
  envelope._internal.clearCache(ENV_B);
});

describe('envelope encryption', () => {
  it('round-trips and tags the ciphertext with the key version', async () => {
    const { value_encrypted, key_version } = await envelope.encryptForEnv(ENV_A, 'postgres://secret');
    expect(value_encrypted.startsWith('v2:1:')).toBe(true);
    expect(key_version).toBe(1);
    expect(value_encrypted).not.toContain('postgres');
    expect(await envelope.decryptForEnv(ENV_A, value_encrypted)).toBe('postgres://secret');
  });

  it('uses a different random data key per environment, stored only wrapped', async () => {
    await envelope.encryptForEnv(ENV_A, 'x');
    await envelope.encryptForEnv(ENV_B, 'x');
    const [a, b] = mockTables.environment_keys;
    expect(a.wrapped_dek).not.toBe(b.wrapped_dek);
    expect(a.wrapped_dek).toMatch(/^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
  });

  it('refuses a ciphertext moved to another environment (AAD binding)', async () => {
    const { value_encrypted } = await envelope.encryptForEnv(ENV_A, 'prod-only');
    // Give env B the same DEK bytes' version slot so only the AAD can save us
    await envelope.encryptForEnv(ENV_B, 'warm');
    await expect(envelope.decryptForEnv(ENV_B, value_encrypted)).rejects.toThrow();
  });

  it('detects tampering with the stored ciphertext', async () => {
    const { value_encrypted } = await envelope.encryptForEnv(ENV_A, 'hello');
    const parts = value_encrypted.split(':');
    parts[4] = parts[4].replace(/.$/, parts[4].endsWith('0') ? '1' : '0');
    await expect(envelope.decryptForEnv(ENV_A, parts.join(':'))).rejects.toThrow();
  });

  it('still reads legacy (global key) values', async () => {
    const { encrypt } = require('../../src/utils/crypto');
    expect(await envelope.decryptForEnv(ENV_A, encrypt('old-secret'))).toBe('old-secret');
  });

  it('rotation re-encrypts everything under a new key and shreds the old one', async () => {
    const first = await envelope.encryptForEnv(ENV_A, 'alpha');
    const second = await envelope.encryptForEnv(ENV_A, 'beta');
    mockTables.env_variables.push(
      { id: 1, key: 'A', environment_id: ENV_A, value_encrypted: first.value_encrypted, key_version: 1 },
      { id: 2, key: 'B', environment_id: ENV_A, value_encrypted: second.value_encrypted, key_version: 1 }
    );

    const result = await envelope.rotateEnvironmentKey(ENV_A);
    expect(result).toEqual({ oldVersion: 1, newVersion: 2, reencrypted: 2 });

    for (const v of mockTables.env_variables) {
      expect(v.value_encrypted.startsWith('v2:2:')).toBe(true);
      expect(v.key_version).toBe(2);
    }
    expect(await envelope.decryptForEnv(ENV_A, mockTables.env_variables[0].value_encrypted)).toBe('alpha');
    expect(await envelope.decryptForEnv(ENV_A, mockTables.env_variables[1].value_encrypted)).toBe('beta');

    const old = mockTables.environment_keys.find((k) => k.key_version === 1);
    expect(old.wrapped_dek).toBeNull(); // crypto-shredded
    expect(old.is_active).toBe(false);
    expect(mockTables.environment_keys.find((k) => k.key_version === 2).is_active).toBe(true);

    // the old ciphertext can no longer be decrypted by anyone, even with the KEK
    envelope._internal.clearCache(ENV_A);
    await expect(envelope.decryptForEnv(ENV_A, first.value_encrypted)).rejects.toThrow(/retired/);
  });

  it('rotation upgrades legacy values to envelope format', async () => {
    const { encrypt } = require('../../src/utils/crypto');
    mockTables.env_variables.push({ id: 1, key: 'OLD', environment_id: ENV_A, value_encrypted: encrypt('legacy'), key_version: 0 });
    await envelope.rotateEnvironmentKey(ENV_A);
    expect(mockTables.env_variables[0].value_encrypted.startsWith('v2:')).toBe(true);
    expect(await envelope.decryptForEnv(ENV_A, mockTables.env_variables[0].value_encrypted)).toBe('legacy');
  });
});
