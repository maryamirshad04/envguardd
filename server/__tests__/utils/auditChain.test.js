const { GENESIS_HASH, computeEntryHash, verifyChain, stableStringify } = require('../../src/utils/auditChain');

function buildChain(n) {
  const rows = [];
  let prev = GENESIS_HASH;
  for (let i = 1; i <= n; i++) {
    const row = {
      chain_id: 'company-1',
      seq: i,
      prev_hash: prev,
      actor_id: 'user-1',
      action: i % 2 ? 'SECRET_UPDATED' : 'SECRET_DELETED',
      resource_type: 'secret',
      resource_id: `res-${i}`,
      metadata: { key: `KEY_${i}`, environmentName: 'production', companyId: 'company-1' },
      ip_address: '1.2.3.4',
      user_agent: 'jest',
      created_at: new Date(Date.UTC(2026, 10, 27, 10, i)).toISOString(),
    };
    row.entry_hash = computeEntryHash(row);
    prev = row.entry_hash;
    rows.push(row);
  }
  return rows;
}

describe('audit hash chain', () => {
  it('stableStringify is key-order independent', () => {
    expect(stableStringify({ b: 1, a: { d: 1, c: 2 } })).toBe(stableStringify({ a: { c: 2, d: 1 }, b: 1 }));
  });

  it('accepts an untouched chain and reports the head', () => {
    const rows = buildChain(5);
    const r = verifyChain(rows);
    expect(r.valid).toBe(true);
    expect(r.checked).toBe(5);
    expect(r.headHash).toBe(rows[4].entry_hash);
  });

  it('accepts an empty chain', () => {
    expect(verifyChain([]).valid).toBe(true);
  });

  it('is independent of the order rows arrive in', () => {
    expect(verifyChain(buildChain(4).reverse()).valid).toBe(true);
  });

  it('detects a modified row (attacker edits metadata)', () => {
    const rows = buildChain(5);
    rows[2].metadata = { ...rows[2].metadata, key: 'TAMPERED' };
    const r = verifyChain(rows);
    expect(r.valid).toBe(false);
    expect(r.brokenAt).toBe(3);
    expect(r.reason).toMatch(/modified/);
  });

  it('detects a changed actor', () => {
    const rows = buildChain(3);
    rows[1].actor_id = 'someone-else';
    expect(verifyChain(rows).valid).toBe(false);
  });

  it('detects a deleted row in the middle', () => {
    const rows = buildChain(5);
    rows.splice(2, 1);
    const r = verifyChain(rows);
    expect(r.valid).toBe(false);
    expect(r.reason).toMatch(/deleted/);
  });

  it('detects a forged row recomputed with a valid own hash but wrong link', () => {
    const rows = buildChain(4);
    rows[1].action = 'SECRET_REVEALED';
    rows[1].entry_hash = computeEntryHash(rows[1]); // attacker fixes this row's hash...
    const r = verifyChain(rows);
    expect(r.valid).toBe(false); // ...but row 3's prev_hash no longer matches
    expect(r.brokenAt).toBe(3);
  });

  it('detects re-ordered rows', () => {
    const rows = buildChain(4);
    const tmp = rows[1].seq;
    rows[1].seq = rows[2].seq;
    rows[2].seq = tmp;
    expect(verifyChain(rows).valid).toBe(false);
  });
});
