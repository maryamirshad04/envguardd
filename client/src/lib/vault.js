// Zero-knowledge vault (browser side). All keys live here, in memory, in the user's browser.
//
//   authenticator (WebAuthn PRF)  ──HKDF──►  KEK  ──unwraps──►  Vault Key (VK)  ──unwraps──►  per-environment DEK  ──►  secret values
//   (or password ──PBKDF2──► KEK  as a clearly-labelled fallback for authenticators without PRF)
//
// The server only ever stores: the wrapped VK, the wrapped DEKs and ciphertext values.

const enc = { encode: (s) => new TextEncoder().encode(s) };
const dec = { decode: (b) => new TextDecoder().decode(b) };
const subtle = () => globalThis.crypto.subtle;

export const PBKDF2_ITERATIONS = 600000;

// ---------- base64url ----------
export function toB64u(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  bytes.forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromB64u(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

// ---------- AEAD helpers (AES-256-GCM, "iv.ciphertext" strings) ----------
async function seal(key, bytes, aad = '') {
  const iv = rand(12);
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, bytes));
  return `${toB64u(iv)}.${toB64u(ct)}`;
}
async function open(key, sealed, aad = '') {
  const [iv, ct] = sealed.split('.');
  return new Uint8Array(
    await subtle().decrypt({ name: 'AES-GCM', iv: fromB64u(iv), additionalData: enc.encode(aad) }, key, fromB64u(ct))
  );
}
const importAesKey = (raw, usages) => subtle().importKey('raw', raw, { name: 'AES-GCM' }, false, usages);

// ---------- KEK derivation ----------
export async function kekFromPrf(prfOutput) {
  const base = await subtle().importKey('raw', prfOutput, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode('envguard-vault-kek-v1') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function kekFromPassword(password, salt, iterations = PBKDF2_ITERATIONS) {
  const base = await subtle().importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

// ---------- WebAuthn PRF ----------
export function webauthnAvailable() {
  return typeof window !== 'undefined' && !!window.PublicKeyCredential && !!navigator.credentials;
}

/** Ask the passkey for its PRF output for `saltB64u`. Throws a friendly error if unsupported. */
export async function prfOutput(credentialIdB64u, saltB64u) {
  const cred = await navigator.credentials.get({
    publicKey: {
      challenge: rand(32),
      rpId: window.location.hostname,
      allowCredentials: [{ id: fromB64u(credentialIdB64u), type: 'public-key' }],
      userVerification: 'required',
      timeout: 60000,
      extensions: { prf: { eval: { first: fromB64u(saltB64u) } } },
    },
  });
  const ext = cred?.getClientExtensionResults?.() || {};
  const first = ext.prf?.results?.first;
  if (!first) {
    throw new Error(
      'This passkey/browser does not support the WebAuthn PRF extension. Register a hardware security key (or a PRF-capable passkey), or use the password fallback.'
    );
  }
  return new Uint8Array(first);
}

// ---------- vault lifecycle ----------
let vaultKey = null; // CryptoKey, never leaves this module
let unlockHandler = null;
const envKeyCache = new Map(); // `${envId}:${version}` -> CryptoKey

export const isUnlocked = () => !!vaultKey;
export function lock() {
  vaultKey = null;
  envKeyCache.clear();
}
export function setUnlockHandler(fn) {
  unlockHandler = fn;
}
export async function ensureUnlocked() {
  if (vaultKey) return;
  if (!unlockHandler) throw new Error('Vault is locked');
  await unlockHandler();
  if (!vaultKey) throw new Error('Vault is locked');
}

/** Create a brand-new vault. Returns the material to send to the server (all wrapped / public). */
export async function createVault({ kind, credentialId, password }) {
  const kdfSalt = rand(32);
  let kek;
  let kdfIterations = null;
  if (kind === 'prf') {
    kek = await kekFromPrf(await prfOutput(credentialId, toB64u(kdfSalt)));
  } else {
    kdfIterations = PBKDF2_ITERATIONS;
    kek = await kekFromPassword(password, kdfSalt, kdfIterations);
  }
  const rawVk = rand(32);
  const wrappedVaultKey = await seal(kek, rawVk, 'vault-key');
  vaultKey = await importAesKey(rawVk, ['encrypt', 'decrypt']);
  rawVk.fill(0);
  return { kind, credentialId: kind === 'prf' ? credentialId : undefined, kdfSalt: toB64u(kdfSalt), kdfIterations, wrappedVaultKey };
}

/** Unlock with server-provided material (+ password for the fallback kind). */
export async function unlockVault(material, password) {
  const salt = material.kdf_salt;
  let kek;
  if (material.kind === 'prf') {
    kek = await kekFromPrf(await prfOutput(material.credential_id, salt));
  } else {
    kek = await kekFromPassword(password, fromB64u(salt), material.kdf_iterations);
  }
  let rawVk;
  try {
    rawVk = await open(kek, material.wrapped_vault_key, 'vault-key');
  } catch {
    throw new Error(material.kind === 'prf' ? 'Could not unlock the vault with this passkey' : 'Wrong vault password');
  }
  vaultKey = await importAesKey(rawVk, ['encrypt', 'decrypt']);
  rawVk.fill(0);
}

// ---------- per-environment data keys ----------

/** Wrap with AAD fixed to a label so it can be created before the env id exists. */
export const DEK_AAD = 'dek:env';
export async function createDek() {
  if (!vaultKey) throw new Error('Vault is locked');
  const raw = rand(32);
  const wrappedDek = await seal(vaultKey, raw, DEK_AAD);
  const dek = await importAesKey(raw, ['encrypt', 'decrypt']);
  raw.fill(0);
  return { wrappedDek, dek };
}

export async function loadEnvironmentKeys(envId, keys) {
  if (!vaultKey) throw new Error('Vault is locked');
  for (const k of keys) {
    const cacheId = `${envId}:${k.key_version}`;
    if (envKeyCache.has(cacheId) || !k.wrapped_dek) continue;
    const raw = await open(vaultKey, k.wrapped_dek, DEK_AAD);
    envKeyCache.set(cacheId, await importAesKey(raw, ['encrypt', 'decrypt']));
    raw.fill(0);
  }
}

export function cacheEnvironmentKey(envId, version, dek) {
  envKeyCache.set(`${envId}:${version}`, dek);
}

// ---------- values:  zk1:<version>:<iv>:<ciphertext> ----------
export async function encryptValue(envId, version, plaintext, dekOverride) {
  const dek = dekOverride || envKeyCache.get(`${envId}:${version}`);
  if (!dek) throw new Error('Environment key not loaded');
  const iv = rand(12);
  const ct = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(`zk:${envId}`) }, dek, enc.encode(String(plaintext)))
  );
  return `zk1:${version}:${toB64u(iv)}:${toB64u(ct)}`;
}

export async function decryptValue(envId, payload) {
  const [, version, iv, ct] = payload.split(':');
  const dek = envKeyCache.get(`${envId}:${Number(version)}`);
  if (!dek) throw new Error('Environment key not loaded');
  const pt = await subtle().decrypt(
    { name: 'AES-GCM', iv: fromB64u(iv), additionalData: enc.encode(`zk:${envId}`) },
    dek,
    fromB64u(ct)
  );
  return dec.decode(pt);
}

export const isZkValue = (v) => typeof v === 'string' && v.startsWith('zk1:');
export const activeVersion = (envId) => {
  let max = 0;
  for (const k of envKeyCache.keys()) {
    const [id, ver] = k.split(':');
    if (id === envId) max = Math.max(max, Number(ver));
  }
  return max;
};
