// Browser-side encryption (Web Crypto API). Used for one-time share links so the
// server only ever stores ciphertext; the key lives in the URL #fragment, which
// browsers never send over the network.

function toB64Url(bytes) {
  let s = '';
  bytes.forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64Url(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export async function encryptJson(obj) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(obj));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
  const rawKey = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  return { key: toB64Url(rawKey), iv: toB64Url(iv), ciphertext: toB64Url(ct) };
}

export async function decryptJson({ key, iv, ciphertext }) {
  const cryptoKey = await crypto.subtle.importKey('raw', fromB64Url(key), { name: 'AES-GCM' }, false, ['decrypt']);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64Url(iv) }, cryptoKey, fromB64Url(ciphertext));
  return JSON.parse(new TextDecoder().decode(pt));
}
