// Minimal in-memory stand-in for the parts of supabase-js that EnvGuard uses.
// Good enough to run the real Express routes end-to-end in tests without a database.
const crypto = require('crypto');

function createFakeSupabase(seed = {}) {
  const tables = {};
  const uniques = {
    audit_logs: [['chain_id', 'seq']],
    environment_keys: [['environment_id', 'key_version']],
    env_variables: [['environment_id', 'key']],
    environments: [['project_id', 'name']],
    zk_environment_keys: [['environment_id', 'key_version']],
    vault_keys: [['user_id']],
  };
  for (const [t, rows] of Object.entries(seed)) tables[t] = rows.map((r) => ({ ...r }));
  const T = (name) => (tables[name] = tables[name] || []);

  function builder(table) {
    let op = 'select';
    let payload = null;
    let onConflict = null;
    const filters = [];
    let orderBy = null;
    let lim = null;
    let rangeArgs = null;
    let wantSingle = false;
    let wantMaybe = false;
    let returnRows = false;

    const b = {
      select() { if (op !== 'select') returnRows = true; return b; },
      insert(p) { op = 'insert'; payload = p; return b; },
      update(p) { op = 'update'; payload = p; return b; },
      upsert(p, opts) { op = 'upsert'; payload = p; onConflict = opts?.onConflict?.split(','); return b; },
      delete() { op = 'delete'; return b; },
      eq(c, v) { filters.push((r) => r[c] === v); return b; },
      neq(c, v) { filters.push((r) => r[c] !== v); return b; },
      in(c, vs) { filters.push((r) => vs.includes(r[c])); return b; },
      is(c, v) { filters.push((r) => (v === null ? r[c] == null : r[c] === v)); return b; },
      gt(c, v) { filters.push((r) => new Date(r[c]) > new Date(v) || (typeof r[c] === 'number' && r[c] > v)); return b; },
      gte(c, v) { filters.push((r) => new Date(r[c]) >= new Date(v)); return b; },
      lt(c, v) { filters.push((r) => new Date(r[c]) < new Date(v)); return b; },
      ilike() { return b; },
      or() { return b; },
      order(c, o) { orderBy = { c, asc: o?.ascending !== false }; return b; },
      limit(n) { lim = n; return b; },
      range(a, z) { rangeArgs = [a, z]; return b; },
      single() { wantSingle = true; return b; },
      maybeSingle() { wantMaybe = true; wantSingle = true; return b; },
      then(resolve, reject) {
        try { resolve(run()); } catch (e) { (reject || resolve)({ data: null, error: { message: e.message } }); }
      },
    };

    function violates(row, ignore) {
      for (const cols of uniques[table] || []) {
        if (T(table).some((r) => r !== ignore && cols.every((c) => r[c] === row[c]))) return true;
      }
      return false;
    }

    function finish(rows, error = null) {
      if (error) return { data: null, error };
      let out = rows;
      if (orderBy) out = [...out].sort((a, z) => (a[orderBy.c] > z[orderBy.c] ? 1 : -1) * (orderBy.asc ? 1 : -1));
      if (rangeArgs) out = out.slice(rangeArgs[0], rangeArgs[1] + 1);
      if (lim) out = out.slice(0, lim);
      out = out.map((r) => ({ ...r }));
      if (wantSingle) {
        if (!out.length && wantMaybe) return { data: null, error: null };
        return out.length ? { data: out[0], error: null } : { data: null, error: { message: 'No rows', code: 'PGRST116' } };
      }
      return { data: out, error: null };
    }

    function withDefaults(row) {
      return { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...row };
    }

    function run() {
      const rows = T(table);
      if (op === 'select') return finish(rows.filter((r) => filters.every((f) => f(r))));
      if (op === 'insert') {
        const list = (Array.isArray(payload) ? payload : [payload]).map(withDefaults);
        for (const row of list) {
          if (violates(row)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        }
        list.forEach((r) => rows.push(r));
        return returnRows ? finish(list) : { data: null, error: null };
      }
      if (op === 'upsert') {
        const out = [];
        for (const p of Array.isArray(payload) ? payload : [payload]) {
          const existing = onConflict && rows.find((r) => onConflict.every((c) => r[c] === p[c]));
          if (existing) { Object.assign(existing, p); out.push(existing); }
          else { const row = withDefaults(p); rows.push(row); out.push(row); }
        }
        return returnRows ? finish(out) : { data: null, error: null };
      }
      if (op === 'update') {
        if (table === 'audit_logs') return { data: null, error: { message: 'audit_logs is append-only (UPDATE blocked)' } };
        const hit = rows.filter((r) => filters.every((f) => f(r)));
        hit.forEach((r) => Object.assign(r, payload));
        return returnRows ? finish(hit) : { data: null, error: null };
      }
      if (op === 'delete') {
        if (table === 'audit_logs') return { data: null, error: { message: 'audit_logs is append-only (DELETE blocked)' } };
        const keep = rows.filter((r) => !filters.every((f) => f(r)));
        tables[table] = keep;
        return { data: null, error: null };
      }
      return { data: null, error: { message: 'unsupported' } };
    }
    return b;
  }

  return { from: builder, _tables: tables };
}

module.exports = { createFakeSupabase };
