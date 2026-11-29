// Creates (or resets the password of) a verified demo user plus a starter company/project/environments.
//   node src/scripts/seedDemo.js
require('dotenv').config();
const bcrypt = require('bcrypt');
const supabase = require('../config/supabase');

const EMAIL = 'demo@envguard.test';
const PASSWORD = 'Demo1234!';

async function must(label, p) {
  const { data, error } = await p;
  if (error) throw new Error(`${label}: ${error.message}`);
  return data;
}

(async () => {
  const hash = await bcrypt.hash(PASSWORD, 10);
  let user = (await supabase.from('users').select('*').eq('email', EMAIL).maybeSingle()).data;
  if (user) {
    await must('update user', supabase.from('users').update({ password_hash: hash, email_verified: true }).eq('id', user.id));
  } else {
    user = await must('create user', supabase.from('users').insert({ email: EMAIL, password_hash: hash, email_verified: true, is_admin: true }).select().single());
  }

  let company = (await supabase.from('company_members').select('company_id, companies(id, slug)').eq('user_id', user.id).limit(1)).data?.[0]?.companies;
  if (!company) {
    company = await must('company', supabase.from('companies').insert({ name: 'Demo Company', slug: 'demo-co', created_by: user.id }).select().single());
    await must('member', supabase.from('company_members').insert({ company_id: company.id, user_id: user.id, role: 'admin' }));
  }

  let project = (await supabase.from('projects').select('*').eq('company_id', company.id).eq('slug', 'web-app').maybeSingle()).data;
  if (!project) {
    project = await must('project', supabase.from('projects').insert({ company_id: company.id, name: 'Web App', slug: 'web-app' }).select().single());
  }
  for (const [name, prot] of [['development', false], ['production', true]]) {
    const { data: e } = await supabase.from('environments').select('id').eq('project_id', project.id).eq('name', name).maybeSingle();
    if (!e) await must('env ' + name, supabase.from('environments').insert({ project_id: project.id, name, is_protected: prot }));
  }
  console.log(`Seeded. Login: ${EMAIL} / ${PASSWORD}  (company slug: ${company.slug})`);
})().catch((e) => { console.error('SEED FAILED:', e.message); process.exit(1); });
