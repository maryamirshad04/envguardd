// LOCAL DEMO: runs the real EnvGuard API against an in-memory database (no Supabase needed).
// Data resets every restart.   Run:  npm run demo     Login: demo@envguard.test / Demo1234!
process.env.JWT_SECRET = process.env.JWT_SECRET || 'demo-secret';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'b'.repeat(64);
process.env.CLIENT_URL = 'http://localhost:3001';
process.env.ALLOWED_ORIGINS = 'http://localhost:3000,http://localhost:3001';
process.env.SUPABASE_URL = 'http://demo';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'demo';
process.env.MAILJET_API_KEY = process.env.MAILJET_API_SECRET = 'demo';
process.env.MAILJET_SENDER_EMAIL = 'demo@envguard.test';

const path = require('path');
const bcrypt = require('bcrypt');
const { createFakeSupabase } = require('../__tests__/helpers/fakeSupabase');

const ids = {
  user: '11111111-1111-4111-8111-111111111111', company: '22222222-2222-4222-8222-222222222222',
  project: '33333333-3333-4333-8333-333333333333', dev: '44444444-4444-4444-8444-444444444444',
  prod: '55555555-5555-4555-8555-555555555555',
};
const db = createFakeSupabase({
  users: [{ id: ids.user, email: 'demo@envguard.test', password_hash: bcrypt.hashSync('Demo1234!', 8), email_verified: true, two_factor_enabled: false, is_admin: true }],
  companies: [{ id: ids.company, slug: 'demo-co', name: 'Demo Company', created_by: ids.user }],
  company_members: [{ company_id: ids.company, user_id: ids.user, role: 'admin' }],
  projects: [{ id: ids.project, company_id: ids.company, slug: 'web-app', name: 'Web App' }],
  environments: [
    { id: ids.dev, project_id: ids.project, name: 'development', is_protected: false },
    { id: ids.prod, project_id: ids.project, name: 'production', is_protected: true },
  ],
  passkeys: [],
});
const cfgPath = require.resolve('../src/config/supabase');
require.cache[cfgPath] = { id: cfgPath, filename: cfgPath, loaded: true, exports: db };

const app = require('../app');
(async () => {
  const { encryptForEnv } = require('../src/utils/envelope');
  for (const [env, key, val, secret] of [[ids.dev, 'DATABASE_URL', 'postgres://dev-user:dev-pass@localhost/db', true], [ids.dev, 'APP_NAME', 'EnvGuard Demo', false], [ids.prod, 'STRIPE_SECRET_KEY', 'sk_live_DEMO_ONLY_123', true]]) {
    const { value_encrypted, key_version } = await encryptForEnv(env, val);
    db._tables.env_variables = db._tables.env_variables || [];
    db._tables.env_variables.push({ id: require('crypto').randomUUID(), environment_id: env, key, value_encrypted, key_version, is_secret: secret, updated_at: new Date().toISOString() });
  }
  app.listen(5055, () => console.log('EnvGuard DEMO API on http://localhost:5055  (login demo@envguard.test / Demo1234!)'));
})();
