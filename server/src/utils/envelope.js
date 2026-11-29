/**
 * Envelope encryption: every environment has its own random 256-bit data key (DEK).
 * Secret values are encrypted with the DEK; the DEK is stored only *wrapped*
 * (encrypted) by the master key-encryption key (KEK). Consequences:
 *   - a leaked DEK exposes one environment, not the whole vault;
 *   - rotating an environment's key never touches other environments;
 *   - ciphertext is bound (AES-GCM AAD) to its environment, so the server cannot
 *     silently move a ciphertext from "dev" into "production".
 *
 * Stored value format:   v2:<keyVersion>:<ivHex>:<tagHex>:<ciphertextHex>
 * Legacy rows (global-key format  iv:tag:ct) are still readable and are upgraded
 * the next time the environment key is rotated.
 */
const crypto = require('crypto');
const supabase = require('../config/supabase');
const { decrypt: legacyDecrypt } = require('./crypto');

const ALGORITHM = 'aes-256-gcm';
const CACHE_TTL_MS = 60 * 1000;
const dekCache = new Map(); // `${envId}:${version}` -> { dek, expires }

function getKek() {
  const hex = process.env.MASTER_KEK || process.env.ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) {
    throw new Error('MASTER_KEK (or ENCRYPTION_KEY) must be a 64-character hex string (32 bytes)');
  }
  return Buffer.from(hex, 'hex');
}

function gcmEncrypt(key, plaintextBuf, aad) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ct };
}

function gcmDecrypt(key, { iv, tag, ct }, aad) {
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function wrapDek(dek, envId, version) {
  const { iv, tag, ct } = gcmEncrypt(getKek(), dek, `dek:${envId}:${version}`);
  return `${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('hex')}`;
}

function unwrapDek(wrapped, envId, version) {
  const [iv, tag, ct] = wrapped.split(':').map((h) => Buffer.from(h, 'hex'));
  return gcmDecrypt(getKek(), { iv, tag, ct }, `dek:${envId}:${version}`);
}

function cacheGet(envId, version) {
  const hit = dekCache.get(`${envId}:${version}`);
  if (hit && hit.expires > Date.now()) return hit.dek;
  dekCache.delete(`${envId}:${version}`);
  return null;
}

function cacheSet(envId, version, dek) {
  dekCache.set(`${envId}:${version}`, { dek, expires: Date.now() + CACHE_TTL_MS });
}

function clearCache(envId) {
  for (const k of dekCache.keys()) if (k.startsWith(`${envId}:`)) dekCache.delete(k);
}

async function loadKeyRow(envId, version) {
  let q = supabase.from('environment_keys').select('*').eq('environment_id', envId);
  q = version === undefined ? q.eq('is_active', true) : q.eq('key_version', version);
  const { data, error } = await q.order('key_version', { ascending: false }).limit(1);
  if (error) throw new Error(`Could not load environment key: ${error.message}`);
  return data?.[0] || null;
}

async function createKeyVersion(envId, version) {
  const dek = crypto.randomBytes(32);
  const row = {
    environment_id: envId,
    key_version: version,
    wrapped_dek: wrapDek(dek, envId, version),
    is_active: false,
  };
  const { error } = await supabase.from('environment_keys').insert(row);
  if (error) throw new Error(`Could not create environment key: ${error.message}`);
  return { dek, version };
}

async function activate(envId, version) {
  await supabase.from('environment_keys').update({ is_active: false }).eq('environment_id', envId).eq('is_active', true);
  const { error } = await supabase
    .from('environment_keys')
    .update({ is_active: true })
    .eq('environment_id', envId)
    .eq('key_version', version);
  if (error) throw new Error(`Could not activate environment key: ${error.message}`);
}

/** Returns { dek, version } for the active key, creating version 1 on first use. */
async function getActiveDek(envId) {
  const row = await loadKeyRow(envId);
  if (row?.wrapped_dek) {
    let dek = cacheGet(envId, row.key_version);
    if (!dek) {
      dek = unwrapDek(row.wrapped_dek, envId, row.key_version);
      cacheSet(envId, row.key_version, dek);
    }
    return { dek, version: row.key_version };
  }
  const created = await createKeyVersion(envId, 1);
  await activate(envId, 1);
  cacheSet(envId, 1, created.dek);
  return created;
}

async function getDekByVersion(envId, version) {
  let dek = cacheGet(envId, version);
  if (dek) return dek;
  const row = await loadKeyRow(envId, version);
  if (!row?.wrapped_dek) {
    throw new Error(`Key version ${version} for this environment is retired or missing`);
  }
  dek = unwrapDek(row.wrapped_dek, envId, version);
  cacheSet(envId, version, dek);
  return dek;
}

function seal(dek, version, envId, plaintext) {
  const { iv, tag, ct } = gcmEncrypt(dek, Buffer.from(String(plaintext), 'utf8'), `val:${envId}`);
  return `v2:${version}:${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('hex')}`;
}

function isEnvelope(payload) {
  return typeof payload === 'string' && payload.startsWith('v2:');
}

async function encryptForEnv(envId, plaintext) {
  const { dek, version } = await getActiveDek(envId);
  return { value_encrypted: seal(dek, version, envId, plaintext), key_version: version };
}

/** Encrypt many values with one key lookup. */
async function encryptManyForEnv(envId, plaintexts) {
  const { dek, version } = await getActiveDek(envId);
  return { values: plaintexts.map((p) => seal(dek, version, envId, p)), key_version: version };
}

async function decryptForEnv(envId, payload) {
  if (typeof payload === 'string' && payload.startsWith('zk1:')) {
    throw new Error('Zero-knowledge value: only the owner\'s browser can decrypt it');
  }
  if (!isEnvelope(payload)) return legacyDecrypt(payload);
  const [, versionStr, ivHex, tagHex, ctHex] = payload.split(':');
  const version = Number(versionStr);
  const dek = await getDekByVersion(envId, version);
  return gcmDecrypt(
    dek,
    { iv: Buffer.from(ivHex, 'hex'), tag: Buffer.from(tagHex, 'hex'), ct: Buffer.from(ctHex, 'hex') },
    `val:${envId}`
  ).toString('utf8');
}

/**
 * Rotate an environment's data key: generate DEK v(n+1), re-encrypt every variable
 * under it, activate it, then crypto-shred the old wrapped DEK.
 * @returns {{ oldVersion: number, newVersion: number, reencrypted: number }}
 */
async function rotateEnvironmentKey(envId) {
  const current = await getActiveDek(envId);
  const newVersion = current.version + 1;

  const { data: vars, error } = await supabase.from('env_variables').select('id, key, value_encrypted').eq('environment_id', envId);
  if (error) throw new Error(`Could not read variables for rotation: ${error.message}`);

  const next = await createKeyVersion(envId, newVersion);

  const plaintexts = [];
  for (const v of vars) plaintexts.push(await decryptForEnv(envId, v.value_encrypted));

  for (let i = 0; i < vars.length; i++) {
    const { error: upErr } = await supabase
      .from('env_variables')
      .update({
        value_encrypted: seal(next.dek, newVersion, envId, plaintexts[i]),
        key_version: newVersion,
        updated_at: new Date().toISOString(),
      })
      .eq('id', vars[i].id);
    if (upErr) throw new Error(`Rotation aborted while re-encrypting "${vars[i].key}": ${upErr.message}`);
  }

  await activate(envId, newVersion);
  await supabase
    .from('environment_keys')
    .update({ wrapped_dek: null, retired_at: new Date().toISOString() })
    .eq('environment_id', envId)
    .eq('key_version', current.version);

  clearCache(envId);
  cacheSet(envId, newVersion, next.dek);
  return { oldVersion: current.version, newVersion, reencrypted: vars.length };
}

async function getKeyInfo(envId) {
  const { data, error } = await supabase
    .from('environment_keys')
    .select('key_version, is_active, created_at, retired_at')
    .eq('environment_id', envId)
    .order('key_version', { ascending: false });
  if (error) throw new Error(error.message);
  return data || [];
}

module.exports = {
  encryptForEnv,
  encryptManyForEnv,
  decryptForEnv,
  rotateEnvironmentKey,
  getKeyInfo,
  isEnvelope,
  _internal: { wrapDek, unwrapDek, clearCache },
};
