/**
 * @jest-environment node
 */
import * as vault from '@/lib/vault';

// Simulates a hardware authenticator's PRF: same credential + same salt => same 32 secret bytes.
function installFakeAuthenticator({ supportsPrf = true } = {}) {
  const secret = new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256);
  globalThis.window = { location: { hostname: 'localhost' }, PublicKeyCredential: function () {} };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      credentials: {
        get: async ({ publicKey }) => ({
          getClientExtensionResults: () =>
            supportsPrf
              ? {
                  prf: {
                    results: {
                      first: (() => {
                        // PRF(secret, salt): mix the salt into the secret deterministically
                        const salt = new Uint8Array(publicKey.extensions.prf.eval.first);
                        return Uint8Array.from(secret, (b, i) => b ^ salt[i % salt.length]).buffer;
                      })(),
                    },
                  },
                }
              : {},
        }),
      },
    },
  });
}

beforeEach(() => {
  vault.lock();
  installFakeAuthenticator();
});

describe('zero-knowledge vault (password fallback)', () => {
  it('creates, locks and unlocks with the right password only', async () => {
    const m = await vault.createVault({ kind: 'password', password: 'correct horse battery' });
    expect(vault.isUnlocked()).toBe(true);
    expect(m.kdfIterations).toBeGreaterThanOrEqual(300000);

    const material = { kind: 'password', kdf_salt: m.kdfSalt, kdf_iterations: m.kdfIterations, wrapped_vault_key: m.wrappedVaultKey };
    vault.lock();
    expect(vault.isUnlocked()).toBe(false);

    await expect(vault.unlockVault(material, 'wrong password')).rejects.toThrow(/Wrong vault password/);
    expect(vault.isUnlocked()).toBe(false);

    await vault.unlockVault(material, 'correct horse battery');
    expect(vault.isUnlocked()).toBe(true);
  }, 30000);
});

describe('zero-knowledge vault (WebAuthn PRF)', () => {
  const credentialId = vault.toB64u(new Uint8Array(16).fill(9));

  it('is bound to the authenticator: the same passkey unlocks it, nothing else does', async () => {
    const m = await vault.createVault({ kind: 'prf', credentialId });
    const material = { kind: 'prf', credential_id: credentialId, kdf_salt: m.kdfSalt, wrapped_vault_key: m.wrappedVaultKey };
    expect(m.kdfIterations).toBeNull();

    vault.lock();
    await vault.unlockVault(material);
    expect(vault.isUnlocked()).toBe(true);

    // A different authenticator (different PRF secret) cannot unwrap the vault key.
    vault.lock();
    const original = navigator.credentials.get;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        credentials: {
          get: async () => ({ getClientExtensionResults: () => ({ prf: { results: { first: new Uint8Array(32).fill(1).buffer } } }) }),
        },
      },
    });
    await expect(vault.unlockVault(material)).rejects.toThrow(/Could not unlock/);
    expect(original).toBeDefined();
  });

  it('gives a clear error when the authenticator has no PRF support', async () => {
    installFakeAuthenticator({ supportsPrf: false });
    await expect(vault.createVault({ kind: 'prf', credentialId })).rejects.toThrow(/does not support the WebAuthn PRF/);
  });
});

describe('envelope encryption in the browser', () => {
  const ENV = 'env-1';

  async function setup() {
    await vault.createVault({ kind: 'password', password: 'pw-for-tests' });
    const { wrappedDek, dek } = await vault.createDek();
    vault.cacheEnvironmentKey(ENV, 1, dek);
    return wrappedDek;
  }

  it('encrypts values so the server only sees ciphertext, and decrypts them back', async () => {
    await setup();
    const ct = await vault.encryptValue(ENV, 1, 'postgres://user:hunter2@db');
    expect(ct.startsWith('zk1:1:')).toBe(true);
    expect(ct).not.toContain('hunter2');
    expect(await vault.decryptValue(ENV, ct)).toBe('postgres://user:hunter2@db');
    expect(await vault.encryptValue(ENV, 1, 'same')).not.toBe(await vault.encryptValue(ENV, 1, 'same'));
  }, 30000);

  it('restores the data key from its wrapped form after the vault is locked and unlocked again', async () => {
    const m = await vault.createVault({ kind: 'password', password: 'pw-for-tests' });
    const { wrappedDek, dek } = await vault.createDek();
    vault.cacheEnvironmentKey(ENV, 1, dek);
    const ct = await vault.encryptValue(ENV, 1, 'top-secret');

    vault.lock(); // closing the tab / logging out forgets every key
    await expect(vault.decryptValue(ENV, ct)).rejects.toThrow(/not loaded/);

    await vault.unlockVault({ kind: 'password', kdf_salt: m.kdfSalt, kdf_iterations: m.kdfIterations, wrapped_vault_key: m.wrappedVaultKey }, 'pw-for-tests');
    await vault.loadEnvironmentKeys(ENV, [{ key_version: 1, wrapped_dek: wrappedDek }]);
    expect(await vault.decryptValue(ENV, ct)).toBe('top-secret');
  }, 60000);

  it('rejects tampered ciphertext', async () => {
    await setup();
    const ct = await vault.encryptValue(ENV, 1, 'abc');
    const parts = ct.split(':');
    parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith('AA') ? 'BB' : 'AA');
    await expect(vault.decryptValue(ENV, parts.join(':'))).rejects.toThrow();
  }, 30000);

  it('binds ciphertext to its environment (cannot be moved to another one)', async () => {
    await setup();
    const ct = await vault.encryptValue(ENV, 1, 'only-for-env-1');
    const { dek } = await vault.createDek();
    vault.cacheEnvironmentKey('env-2', 1, dek);
    await expect(vault.decryptValue('env-2', ct)).rejects.toThrow();
  }, 30000);
});
