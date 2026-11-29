const express = require('express');
const crypto = require('crypto');
const supabase = require('../config/supabase');
const requireAuth = require('../middleware/auth');
const { requireMember, requireAdmin } = require('../middleware/companyAccess');
const { encryptForEnv, encryptManyForEnv, decryptForEnv, rotateEnvironmentKey, getKeyInfo } = require('../utils/envelope');
const { enforceStepUp } = require('../utils/stepUp');
const { sendInviteEmail } = require('../config/mailjet');
const logger = require('../utils/logger');
const { maskEmail, generateUniqueSlug } = require('../utils/helpers');
const { logAuditEvent } = require('../utils/audit');
const {
  SECRET_CREATED, SECRET_UPDATED, SECRET_DELETED, SECRET_IMPORTED, SECRET_REVEALED, SECRET_SYNCED, SECRET_LISTED,
  KEY_ROTATED, ENVIRONMENT_PROTECTION_CHANGED,
  PROJECT_CREATED, PROJECT_DELETED,
  COMPANY_CREATED, COMPANY_DELETED,
  INVITE_SENT, INVITE_REVOKED,
  ENVIRONMENT_CREATED, ENVIRONMENT_COMPARED
} = require('../constants/auditActions');

const router = express.Router();
router.use(requireAuth);

// ---------- COMPANIES ----------
router.get('/', async (req, res) => {
  logger.info({ userId: req.user.userId }, 'Fetching user companies');

  const { data, error } = await supabase
    .from('company_members')
    .select('role, joined_at, companies(id, name, slug, created_at)')
    .eq('user_id', req.user.userId);

  if (error) {
    logger.error({ userId: req.user.userId, error: error.message }, 'Failed to fetch companies');
    return res.status(500).json({ error: error.message });
  }

  const companies = data
    .filter((row) => row.companies)
    .map((row) => ({ ...row.companies, role: row.role, joined_at: row.joined_at }));

  res.json({ companies });
});

router.post('/', async (req, res) => {
  const { name } = req.body;
  logger.info({ userId: req.user.userId, companyName: name }, 'Creating new company');

  if (!name?.trim()) {
    return res.status(400).json({ error: 'Company name is required' });
  }

  let slug;
  try {
    slug = await generateUniqueSlug(name.trim(), 'companies');
  } catch (err) {
    logger.error({ userId: req.user.userId, error: err.message }, 'Slug generation failed');
    return res.status(500).json({ error: 'Failed to generate unique slug' });
  }

  const { data: company, error } = await supabase
    .from('companies')
    .insert({ name: name.trim(), slug, created_by: req.user.userId })
    .select()
    .single();

  if (error) {
    logger.error({ userId: req.user.userId, error: error.message }, 'Failed to create company');
    return res.status(500).json({ error: error.message });
  }

  const { error: memberError } = await supabase
    .from('company_members')
    .insert({ company_id: company.id, user_id: req.user.userId, role: 'admin' });

  if (memberError) {
    logger.error({ userId: req.user.userId, companyId: company.id, error: memberError.message }, 'Failed to add creator as member');
    return res.status(500).json({ error: memberError.message });
  }

  // AUDIT: Company created
  logAuditEvent({
    actorId: req.user.userId,
    action: COMPANY_CREATED,
    resourceType: 'company',
    resourceId: company.id,
    metadata: {
      name: company.name,
      slug: company.slug,
      companyId: company.id,
    },
    req,
  });

  res.status(201).json({ company: { ...company, role: 'admin' } });
});

router.get('/:companySlug', requireMember, async (req, res) => {
  const companyId = req.companyId;
  logger.info({ userId: req.user.userId, companyId }, 'Fetching company details');

  const { data: company, error } = await supabase
    .from('companies')
    .select('*')
    .eq('id', companyId)
    .single();

  if (error) {
    logger.error({ userId: req.user.userId, companyId, error: error.message }, 'Failed to fetch company');
    return res.status(500).json({ error: error.message });
  }

  res.json({ company: { ...company, role: req.membership.role } });
});

router.patch('/:companySlug', requireMember, requireAdmin, async (req, res) => {
  const { name } = req.body;
  const companyId = req.companyId;
  logger.info({ userId: req.user.userId, companyId, newName: name }, 'Updating company');

  if (!name?.trim()) {
    return res.status(400).json({ error: 'Company name is required' });
  }

  const { data, error } = await supabase
    .from('companies')
    .update({ name: name.trim() })
    .eq('id', companyId)
    .select()
    .single();

  if (error) {
    logger.error({ userId: req.user.userId, companyId, error: error.message }, 'Failed to update company');
    return res.status(500).json({ error: error.message });
  }

  res.json({ company: { ...data, role: req.membership.role } });
});

router.delete('/:companySlug', requireMember, requireAdmin, async (req, res) => {
  const companyId = req.companyId;
  logger.info({ userId: req.user.userId, companyId }, 'Deleting company');

  const { error } = await supabase.from('companies').delete().eq('id', companyId);
  if (error) {
    logger.error({ userId: req.user.userId, companyId, error: error.message }, 'Failed to delete company');
    return res.status(500).json({ error: error.message });
  }

  // AUDIT: Company deleted
  logAuditEvent({
    actorId: req.user.userId,
    action: COMPANY_DELETED,
    resourceType: 'company',
    resourceId: companyId,
    metadata: { companyId },
    req,
  });

  res.status(204).send();
});

// ---------- MEMBERS ----------
router.get('/:companySlug/members', requireMember, async (req, res) => {
  const companyId = req.companyId;
  logger.info({ userId: req.user.userId, companyId }, 'Fetching members');

  const { data, error } = await supabase
    .from('company_members')
    .select('id, role, joined_at, users(id, email)')
    .eq('company_id', companyId);

  if (error) {
    logger.error({ userId: req.user.userId, companyId, error: error.message }, 'Failed to fetch members');
    return res.status(500).json({ error: error.message });
  }

  const members = data.map((m) => ({
    id: m.id,
    role: m.role,
    joined_at: m.joined_at,
    email: m.users?.email,
    user_id: m.users?.id,
  }));

  res.json({ members });
});

// ---------- INVITES ----------
router.get('/:companySlug/invites', requireMember, requireAdmin, async (req, res) => {
  const companyId = req.companyId;
  const { data, error } = await supabase
    .from('invites')
    .select('*')
    .eq('company_id', companyId)
    .eq('status', 'pending')
    .order('created_at', { ascending: false });

  if (error) {
    logger.error({ userId: req.user.userId, companyId, error: error.message }, 'Failed to fetch invites');
    return res.status(500).json({ error: error.message });
  }

  res.json({ invites: data });
});

router.post('/:companySlug/invites', requireMember, requireAdmin, async (req, res) => {
  const { email, role } = req.body;
  const companyId = req.companyId;
  const maskedEmail = maskEmail(email);
  logger.info({ userId: req.user.userId, companyId, email: maskedEmail, role }, 'Creating invite');

  if (!email?.trim() || !['admin', 'member'].includes(role)) {
    return res.status(400).json({ error: 'A valid email and role (admin or member) are required' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  const { data: invite, error } = await supabase
    .from('invites')
    .insert({
      company_id: companyId,
      email: email.trim().toLowerCase(),
      role,
      invited_by: req.user.userId,
      token,
      expires_at: expiresAt,
    })
    .select()
    .single();

  if (error) {
    logger.error({ userId: req.user.userId, companyId, email: maskedEmail, error: error.message }, 'Failed to create invite');
    return res.status(500).json({ error: error.message });
  }

  const { data: company } = await supabase
    .from('companies')
    .select('name')
    .eq('id', companyId)
    .single();

  const inviteLink = `${process.env.CLIENT_URL}/invite/${token}`;
  try {
    await sendInviteEmail({
      toEmail: invite.email,
      companyName: company?.name || 'a company',
      role,
      inviteLink,
      invitedByEmail: req.user.email,
    });
  } catch (mailError) {
    logger.error({ userId: req.user.userId, companyId, inviteId: invite.id, error: mailError.message }, 'Mailjet send failed');
    return res.status(201).json({
      invite,
      warning: `Invite created, but email failed. Share this link manually: ${inviteLink}`,
    });
  }

  // AUDIT: Invite sent
  logAuditEvent({
    actorId: req.user.userId,
    action: INVITE_SENT,
    resourceType: 'invite',
    resourceId: invite.id,
    metadata: {
      email: maskedEmail,
      role: invite.role,
      companyId,
    },
    req,
  });

  res.status(201).json({ invite });
});

router.delete('/:companySlug/invites/:inviteId', requireMember, requireAdmin, async (req, res) => {
  const companyId = req.companyId;
  const { inviteId } = req.params;
  logger.info({ userId: req.user.userId, companyId, inviteId }, 'Revoking invite');

  const { error } = await supabase
    .from('invites')
    .update({ status: 'revoked' })
    .eq('id', inviteId)
    .eq('company_id', companyId);

  if (error) {
    logger.error({ userId: req.user.userId, companyId, inviteId, error: error.message }, 'Failed to revoke invite');
    return res.status(500).json({ error: error.message });
  }

  // AUDIT: Invite revoked
  logAuditEvent({
    actorId: req.user.userId,
    action: INVITE_REVOKED,
    resourceType: 'invite',
    resourceId: inviteId,
    metadata: { companyId },
    req,
  });

  res.status(204).send();
});

// ---------- PROJECTS ----------
async function getCompanyProject(companyId, projectSlug) {
  const { data, error } = await supabase
    .from('projects')
    .select('*')
    .eq('company_id', companyId)
    .eq('slug', projectSlug)
    .single();
  if (error || !data) return null;
  return data;
}

router.get('/:companySlug/projects', requireMember, async (req, res) => {
  const companyId = req.companyId;
  const { data, error } = await supabase
    .from('projects')
    .select('*')
    .eq('company_id', companyId)
    .order('created_at', { ascending: false });

  if (error) {
    logger.error({ userId: req.user.userId, companyId, error: error.message }, 'Failed to fetch projects');
    return res.status(500).json({ error: error.message });
  }

  res.json({ projects: data });
});

router.post('/:companySlug/projects', requireMember, async (req, res) => {
  const { name } = req.body;
  const companyId = req.companyId;
  logger.info({ userId: req.user.userId, companyId, projectName: name }, 'Creating project');

  if (!name?.trim()) {
    return res.status(400).json({ error: 'Project name is required' });
  }

  let slug;
  try {
    slug = await generateUniqueSlug(name.trim(), 'projects');
  } catch (err) {
    logger.error({ userId: req.user.userId, error: err.message }, 'Slug generation failed for project');
    return res.status(500).json({ error: 'Failed to generate unique slug' });
  }

  const { data, error } = await supabase
    .from('projects')
    .insert({ company_id: companyId, name: name.trim(), slug })
    .select()
    .single();

  if (error) {
    logger.error({ userId: req.user.userId, companyId, error: error.message }, 'Failed to create project');
    return res.status(500).json({ error: error.message });
  }

  // Seed default environments
  await supabase
    .from('environments')
    .insert(['development', 'staging', 'production'].map((n) => ({ project_id: data.id, name: n })));

  // AUDIT: Project created
  logAuditEvent({
    actorId: req.user.userId,
    action: PROJECT_CREATED,
    resourceType: 'project',
    resourceId: data.id,
    metadata: {
      name: data.name,
      companyId,
    },
    req,
  });

  res.status(201).json({ project: data });
});

router.get('/:companySlug/projects/:projectSlug', requireMember, async (req, res) => {
  const companyId = req.companyId;
  const { projectSlug } = req.params;
  logger.info({ userId: req.user.userId, companyId, projectSlug }, 'Fetching project details');

  const project = await getCompanyProject(companyId, projectSlug);
  if (!project) {
    return res.status(404).json({ error: 'Project not found' });
  }

  const { data: environments, error } = await supabase
    .from('environments')
    .select('*')
    .eq('project_id', project.id)
    .order('created_at', { ascending: true });

  if (error) {
    logger.error({ userId: req.user.userId, projectId: project.id, error: error.message }, 'Failed to fetch environments');
    return res.status(500).json({ error: error.message });
  }

  res.json({ project, environments });
});

router.patch('/:companySlug/projects/:projectSlug', requireMember, async (req, res) => {
  const { name } = req.body;
  const companyId = req.companyId;
  const { projectSlug } = req.params;
  logger.info({ userId: req.user.userId, companyId, projectSlug, newName: name }, 'Updating project');

  const project = await getCompanyProject(companyId, projectSlug);
  if (!project) {
    return res.status(404).json({ error: 'Project not found' });
  }

  if (!name?.trim()) {
    return res.status(400).json({ error: 'Project name is required' });
  }

  const { data, error } = await supabase
    .from('projects')
    .update({ name: name.trim() })
    .eq('id', project.id)
    .select()
    .single();

  if (error) {
    logger.error({ userId: req.user.userId, projectId: project.id, error: error.message }, 'Failed to update project');
    return res.status(500).json({ error: error.message });
  }

  res.json({ project: data });
});

router.delete('/:companySlug/projects/:projectSlug', requireMember, async (req, res) => {
  const companyId = req.companyId;
  const { projectSlug } = req.params;
  logger.info({ userId: req.user.userId, companyId, projectSlug }, 'Deleting project');

  const project = await getCompanyProject(companyId, projectSlug);
  if (!project) {
    return res.status(404).json({ error: 'Project not found' });
  }

  const { error } = await supabase.from('projects').delete().eq('id', project.id);
  if (error) {
    logger.error({ userId: req.user.userId, projectId: project.id, error: error.message }, 'Failed to delete project');
    return res.status(500).json({ error: error.message });
  }

  // AUDIT: Project deleted
  logAuditEvent({
    actorId: req.user.userId,
    action: PROJECT_DELETED,
    resourceType: 'project',
    resourceId: project.id,
    metadata: {
      name: project.name,
      companyId,
    },
    req,
  });

  res.status(204).send();
});

// ---------- ENVIRONMENTS & VARIABLES ----------
// Zero-knowledge environments: the server only stores ciphertext produced by the owner's browser.
function checkZkWrite(env, userId, values) {
  if (env.zk_owner_id !== userId) {
    return { status: 403, error: 'Only the owner of this zero-knowledge environment can change its secrets' };
  }
  if (!values.every((v) => typeof v === 'string' && /^zk1:\d+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(v))) {
    return { status: 400, error: 'Zero-knowledge environments only accept values encrypted in your browser (zk1:...). The server never sees plaintext.' };
  }
  return null;
}

const listAuditSeen = new Map();
function shouldAuditList(userId, envId) {
  const k = `${userId}:${envId}`;
  const last = listAuditSeen.get(k) || 0;
  if (Date.now() - last < 60 * 1000) return false;
  listAuditSeen.set(k, Date.now());
  return true;
}

async function getCompanyEnvironment(companyId, projectSlug, envId) {
  const project = await getCompanyProject(companyId, projectSlug);
  if (!project) return null;
  const { data, error } = await supabase
    .from('environments')
    .select('*')
    .eq('id', envId)
    .eq('project_id', project.id)
    .single();
  if (error || !data) return null;
  return data;
}

router.post('/:companySlug/projects/:projectSlug/environments', requireMember, async (req, res) => {
  const { name, zero_knowledge, wrappedDek } = req.body;
  const companyId = req.companyId;
  const { projectSlug } = req.params;
  logger.info({ userId: req.user.userId, companyId, projectSlug, envName: name }, 'Creating environment');

  const project = await getCompanyProject(companyId, projectSlug);
  if (!project) {
    return res.status(404).json({ error: 'Project not found' });
  }

  if (!name?.trim()) {
    return res.status(400).json({ error: 'Environment name is required' });
  }

  let zk = false;
  if (zero_knowledge === true) {
    if (typeof wrappedDek !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(wrappedDek) || wrappedDek.length > 2048) {
      return res.status(400).json({ error: 'wrappedDek is required for a zero-knowledge environment' });
    }
    const { data: vault } = await supabase.from('vault_keys').select('user_id').eq('user_id', req.user.userId).maybeSingle();
    if (!vault) return res.status(400).json({ error: 'Set up your zero-knowledge vault first (Settings)' });
    zk = true;
  }

  const { data, error } = await supabase
    .from('environments')
    .insert({
      project_id: project.id,
      name: name.trim().toLowerCase(),
      is_protected: zk || ['production', 'prod'].includes(name.trim().toLowerCase()),
      is_zero_knowledge: zk,
      zk_owner_id: zk ? req.user.userId : null,
    })
    .select()
    .single();

  if (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'That environment already exists in this project' });
    }
    logger.error({ userId: req.user.userId, projectId: project.id, error: error.message }, 'Failed to create environment');
    return res.status(500).json({ error: error.message });
  }

  if (zk) {
    const { error: keyErr } = await supabase
      .from('zk_environment_keys')
      .insert({ environment_id: data.id, key_version: 1, wrapped_dek: wrappedDek, is_active: true });
    if (keyErr) {
      await supabase.from('environments').delete().eq('id', data.id);
      return res.status(500).json({ error: keyErr.message });
    }
  }

  // AUDIT: Environment created
  logAuditEvent({
    actorId: req.user.userId,
    action: ENVIRONMENT_CREATED,
    resourceType: 'environment',
    resourceId: data.id,
    metadata: {
      name: data.name,
      project: project.id,
      zeroKnowledge: zk,
      companyId,
    },
    req,
  });

  res.status(201).json({ environment: data });
});

router.get('/:companySlug/projects/:projectSlug/environments', requireMember, async (req, res) => {
  const companyId = req.companyId;
  const { projectSlug } = req.params;
  logger.info({ userId: req.user.userId, companyId, projectSlug }, 'Fetching environments');

  const project = await getCompanyProject(companyId, projectSlug);
  if (!project) {
    return res.status(404).json({ error: 'Project not found' });
  }

  const { data, error } = await supabase
    .from('environments')
    .select('*')
    .eq('project_id', project.id)
    .order('created_at', { ascending: true });

  if (error) {
    logger.error({ userId: req.user.userId, projectId: project.id, error: error.message }, 'Failed to fetch environments');
    return res.status(500).json({ error: error.message });
  }

  res.json({ environments: data });
});

router.get('/:companySlug/projects/:projectSlug/environments/:envId/variables', requireMember, async (req, res) => {
  const companyId = req.companyId;
  const { projectSlug, envId } = req.params;
  logger.info({ userId: req.user.userId, companyId, projectSlug, envId }, 'Fetching variables');

  const env = await getCompanyEnvironment(companyId, projectSlug, envId);
  if (!env) {
    return res.status(404).json({ error: 'Environment not found' });
  }

  if (await enforceStepUp(req, res, { env, action: 'view_variables', companyId })) return;

  const { data, error } = await supabase
    .from('env_variables')
    .select('*')
    .eq('environment_id', env.id)
    .order('key', { ascending: true });

  if (error) {
    logger.error({ userId: req.user.userId, envId: env.id, error: error.message }, 'Failed to fetch variables');
    return res.status(500).json({ error: error.message });
  }

  if (env.is_zero_knowledge) {
    const isOwner = env.zk_owner_id === req.user.userId;
    let keys = [];
    if (isOwner) {
      const { data: keyRows } = await supabase
        .from('zk_environment_keys')
        .select('key_version, wrapped_dek, is_active')
        .eq('environment_id', env.id);
      keys = (keyRows || []).filter((k) => k.wrapped_dek);
    }
    if (shouldAuditList(req.user.userId, env.id)) {
      logAuditEvent({
        actorId: req.user.userId,
        action: SECRET_LISTED,
        resourceType: 'environment',
        resourceId: env.id,
        metadata: { environment: env.id, environmentName: env.name, count: data.length, zeroKnowledge: true, companyId },
        req,
      });
    }
    return res.json({
      variables: data.map((v) => ({
        id: v.id,
        key: v.key,
        value: isOwner ? v.value_encrypted : null,
        locked: !isOwner,
        is_secret: v.is_secret,
        updated_at: v.updated_at,
      })),
      environment: { id: env.id, name: env.name, is_protected: !!env.is_protected, is_zero_knowledge: true },
      zk: { owner: isOwner, keys },
    });
  }

  const variables = [];
  for (const v of data) {
    variables.push({
      id: v.id,
      key: v.key,
      value: await decryptForEnv(env.id, v.value_encrypted),
      is_secret: v.is_secret,
      updated_at: v.updated_at,
    });
  }

  // AUDIT: listing decrypted values is a read (throttled so page refreshes don't flood the chain)
  if (shouldAuditList(req.user.userId, env.id)) {
    logAuditEvent({
      actorId: req.user.userId,
      action: SECRET_LISTED,
      resourceType: 'environment',
      resourceId: env.id,
      metadata: { environment: env.id, environmentName: env.name, count: variables.length, companyId },
      req,
    });
  }

  res.json({ variables, environment: { id: env.id, name: env.name, is_protected: !!env.is_protected } });
});

router.post('/:companySlug/projects/:projectSlug/environments/:envId/variables', requireMember, async (req, res) => {
  const { key, value, is_secret } = req.body;
  const companyId = req.companyId;
  const { projectSlug, envId } = req.params;
  logger.info({ userId: req.user.userId, companyId, projectSlug, envId, key }, 'Creating/updating variable');

  const env = await getCompanyEnvironment(companyId, projectSlug, envId);
  if (!env) {
    return res.status(404).json({ error: 'Environment not found' });
  }

  if (!key?.trim() || value === undefined || value === '') {
    return res.status(400).json({ error: 'Both key and value are required' });
  }

  if (await enforceStepUp(req, res, { env, action: 'write_variable', companyId })) return;

  let value_encrypted;
  let key_version;
  if (env.is_zero_knowledge) {
    const zkErr = checkZkWrite(env, req.user.userId, [value]);
    if (zkErr) return res.status(zkErr.status).json({ error: zkErr.error });
    value_encrypted = value;
    key_version = Number(String(value).split(':')[1]) || 1;
  } else {
    ({ value_encrypted, key_version } = await encryptForEnv(env.id, value));
  }
  const { data, error } = await supabase
    .from('env_variables')
    .upsert(
      {
        environment_id: env.id,
        key: key.trim(),
        value_encrypted,
        key_version,
        is_secret: is_secret !== false,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'environment_id,key' }
    )
    .select()
    .single();

  if (error) {
    logger.error({ userId: req.user.userId, envId: env.id, key, error: error.message }, 'Failed to save variable');
    return res.status(500).json({ error: error.message });
  }

  // AUDIT: Secret updated (or created, but we'll treat as update for now)
  logAuditEvent({
    actorId: req.user.userId,
    action: SECRET_UPDATED,
    resourceType: 'secret',
    resourceId: data.id,
    metadata: {
      key,
      environment: envId,
      environmentName: env.name,
      is_secret: data.is_secret,
      companyId,
    },
    req,
  });

  res.status(201).json({
    variable: { id: data.id, key: data.key, value, is_secret: data.is_secret, updated_at: data.updated_at },
  });
});

router.delete('/:companySlug/projects/:projectSlug/environments/:envId/variables/:varId', requireMember, async (req, res) => {
  const companyId = req.companyId;
  const { projectSlug, envId, varId } = req.params;
  logger.info({ userId: req.user.userId, companyId, projectSlug, envId, varId }, 'Deleting variable');

  const env = await getCompanyEnvironment(companyId, projectSlug, envId);
  if (!env) {
    return res.status(404).json({ error: 'Environment not found' });
  }

  if (await enforceStepUp(req, res, { env, action: 'delete_variable', companyId })) return;

  // Fetch the key before deletion for audit metadata
  const { data: variable, error: fetchError } = await supabase
    .from('env_variables')
    .select('key')
    .eq('id', varId)
    .eq('environment_id', env.id)
    .single();

  const key = variable?.key || 'unknown';

  const { error } = await supabase
    .from('env_variables')
    .delete()
    .eq('id', varId)
    .eq('environment_id', env.id);

  if (error) {
    logger.error({ userId: req.user.userId, envId: env.id, varId, error: error.message }, 'Failed to delete variable');
    return res.status(500).json({ error: error.message });
  }

  // AUDIT: Secret deleted
  logAuditEvent({
    actorId: req.user.userId,
    action: SECRET_DELETED,
    resourceType: 'secret',
    resourceId: varId,
    metadata: {
      key,
      environment: envId,
      environmentName: env.name,
      companyId,
    },
    req,
  });

  res.status(204).send();
});

router.post('/:companySlug/projects/:projectSlug/environments/:envId/variables/bulk', requireMember, async (req, res) => {
  const { variables } = req.body;
  const companyId = req.companyId;
  const { projectSlug, envId } = req.params;
  logger.info({ userId: req.user.userId, companyId, projectSlug, envId, count: variables?.length }, 'Bulk import');

  const env = await getCompanyEnvironment(companyId, projectSlug, envId);
  if (!env) {
    return res.status(404).json({ error: 'Environment not found' });
  }

  if (!Array.isArray(variables) || variables.length === 0) {
    return res.status(400).json({ error: 'No variables to import' });
  }

  const valid = variables.filter((v) => v.key?.trim() && v.value !== undefined && v.value !== '');
  if (valid.length === 0) {
    return res.status(400).json({ error: 'No valid KEY=VALUE pairs found' });
  }

  if (await enforceStepUp(req, res, { env, action: 'bulk_import', companyId })) return;

  let sealed;
  if (env.is_zero_knowledge) {
    const zkErr = checkZkWrite(env, req.user.userId, valid.map((v) => v.value));
    if (zkErr) return res.status(zkErr.status).json({ error: zkErr.error });
    sealed = { values: valid.map((v) => v.value), key_version: Number(String(valid[0].value).split(':')[1]) || 1 };
  } else {
    sealed = await encryptManyForEnv(env.id, valid.map((v) => v.value));
  }
  const rows = valid.map((v, i) => ({
    environment_id: env.id,
    key: v.key.trim(),
    value_encrypted: sealed.values[i],
    key_version: sealed.key_version,
    is_secret: v.is_secret !== false,
    updated_at: new Date().toISOString(),
  }));

  const { data, error } = await supabase
    .from('env_variables')
    .upsert(rows, { onConflict: 'environment_id,key' })
    .select();

  if (error) {
    logger.error({ userId: req.user.userId, envId: env.id, error: error.message }, 'Bulk import failed');
    return res.status(500).json({ error: error.message });
  }

  const valueByKey = Object.fromEntries(valid.map((v) => [v.key.trim(), v.value]));
  const resultVariables = data.map((v) => ({
    id: v.id,
    key: v.key,
    value: valueByKey[v.key],
    is_secret: v.is_secret,
    updated_at: v.updated_at,
  }));

  // AUDIT: Secret imported (bulk)
  logAuditEvent({
    actorId: req.user.userId,
    action: SECRET_IMPORTED,
    resourceType: 'environment',
    resourceId: env.id,
    metadata: {
      count: resultVariables.length,
      keys: resultVariables.map(v => v.key),
      environmentName: env.name,
      companyId,
    },
    req,
  });

  res.status(201).json({ variables: resultVariables });
});

// ---------- ENVIRONMENT COMPARISON ----------
function fingerprintValue(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

async function getDecryptedVariablesForEnv(envId) {
  const { data, error } = await supabase
    .from('env_variables')
    .select('*')
    .eq('environment_id', envId);
  if (error) throw new Error(error.message);
  const out = [];
  for (const v of data) {
    out.push({
      id: v.id,
      key: v.key,
      value: await decryptForEnv(envId, v.value_encrypted),
      is_secret: v.is_secret,
      updated_at: v.updated_at,
    });
  }
  return out;
}

function classifyDiff(sourceVar, targetVar) {
  if (sourceVar && !targetVar) return 'missing_from_target';
  if (!sourceVar && targetVar) return 'missing_from_source';
  if (fingerprintValue(sourceVar.value) !== fingerprintValue(targetVar.value)) return 'different_value';
  if ((sourceVar.is_secret !== false) !== (targetVar.is_secret !== false)) return 'different_protection';
  return 'same';
}

const COMPARE_PAGE_SIZE_DEFAULT = 15;
const COMPARE_PAGE_SIZE_MAX = 100;

// GET /:companySlug/projects/:projectSlug/compare?source=&target=&page=&pageSize=&q=&status=
router.get('/:companySlug/projects/:projectSlug/compare', requireMember, async (req, res) => {
  const companyId = req.companyId;
  const { projectSlug } = req.params;
  const { source, target } = req.query;

  if (!source || !target) {
    return res.status(400).json({ error: 'source and target environment IDs are required' });
  }
  if (source === target) {
    return res.status(400).json({ error: 'Source and target environments must be different' });
  }

  const project = await getCompanyProject(companyId, projectSlug);
  if (!project) {
    return res.status(404).json({ error: 'Project not found' });
  }

  const sourceEnv = await getCompanyEnvironment(companyId, projectSlug, source);
  const targetEnv = await getCompanyEnvironment(companyId, projectSlug, target);
  if (!sourceEnv || !targetEnv) {
    return res.status(404).json({ error: 'Environment not found' });
  }

  if (sourceEnv.is_zero_knowledge || targetEnv.is_zero_knowledge) {
    return res.status(400).json({ error: 'Zero-knowledge environments cannot be compared on the server (it cannot read them).' });
  }

  let sourceVars, targetVars;
  try {
    [sourceVars, targetVars] = await Promise.all([
      getDecryptedVariablesForEnv(sourceEnv.id),
      getDecryptedVariablesForEnv(targetEnv.id),
    ]);
  } catch (err) {
    logger.error({ userId: req.user.userId, error: err.message }, 'Failed to load variables for comparison');
    return res.status(500).json({ error: err.message });
  }

  const sourceByKey = new Map(sourceVars.map((v) => [v.key, v]));
  const targetByKey = new Map(targetVars.map((v) => [v.key, v]));
  const allKeys = new Set([...sourceByKey.keys(), ...targetByKey.keys()]);

  let rows = Array.from(allKeys).sort().map((key) => {
    const sVar = sourceByKey.get(key) || null;
    const tVar = targetByKey.get(key) || null;
    const status = classifyDiff(sVar, tVar);

    const sourcePlain = sVar && sVar.is_secret === false;
    const targetPlain = tVar && tVar.is_secret === false;

    return {
      key,
      status,
      source: sVar
        ? { id: sVar.id, is_secret: sVar.is_secret, value: sourcePlain ? sVar.value : null, updated_at: sVar.updated_at }
        : null,
      target: tVar
        ? { id: tVar.id, is_secret: tVar.is_secret, value: targetPlain ? tVar.value : null, updated_at: tVar.updated_at }
        : null,
    };
  });

  const statusFilter = (req.query.status || 'all').trim();
  if (statusFilter && statusFilter !== 'all') {
    rows = rows.filter((r) => r.status === statusFilter);
  }

  const q = (req.query.q || '').trim().toLowerCase();
  if (q) {
    rows = rows.filter((r) => r.key.toLowerCase().includes(q));
  }

  const summary = { same: 0, missing_from_target: 0, missing_from_source: 0, different_value: 0, different_protection: 0 };
  for (const r of rows) summary[r.status] = (summary[r.status] || 0) + 1;

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(
    COMPARE_PAGE_SIZE_MAX,
    Math.max(1, parseInt(req.query.pageSize, 10) || COMPARE_PAGE_SIZE_DEFAULT)
  );
  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const pageSafe = Math.min(page, totalPages);
  const from = (pageSafe - 1) * pageSize;
  const paginated = rows.slice(from, from + pageSize);

  logAuditEvent({
    actorId: req.user.userId,
    action: ENVIRONMENT_COMPARED,
    resourceType: 'environment',
    resourceId: sourceEnv.id,
    metadata: { sourceEnv: sourceEnv.id, targetEnv: targetEnv.id, project: project.id, companyId },
    req,
  });

  res.json({
    rows: paginated,
    summary,
    pagination: { page: pageSafe, pageSize, total, totalPages },
    environments: { source: sourceEnv, target: targetEnv },
  });
});

// POST /:companySlug/projects/:projectSlug/compare/reveal  { environmentId, varId }
router.post('/:companySlug/projects/:projectSlug/compare/reveal', requireMember, async (req, res) => {
  const companyId = req.companyId;
  const { projectSlug } = req.params;
  const { environmentId, varId } = req.body;

  if (!environmentId || !varId) {
    return res.status(400).json({ error: 'environmentId and varId are required' });
  }

  const env = await getCompanyEnvironment(companyId, projectSlug, environmentId);
  if (!env) {
    return res.status(404).json({ error: 'Environment not found' });
  }

  const { data: variable, error } = await supabase
    .from('env_variables')
    .select('*')
    .eq('id', varId)
    .eq('environment_id', env.id)
    .single();

  if (error || !variable) {
    return res.status(404).json({ error: 'Variable not found' });
  }

  if (env.is_zero_knowledge) return res.status(400).json({ error: 'Zero-knowledge secrets are revealed in your browser, not on the server.' });
  if (await enforceStepUp(req, res, { env, action: 'reveal_variable', companyId })) return;

  const value = await decryptForEnv(env.id, variable.value_encrypted);

  logAuditEvent({
    actorId: req.user.userId,
    action: SECRET_REVEALED,
    resourceType: 'secret',
    resourceId: variable.id,
    metadata: { key: variable.key, environment: env.id, environmentName: env.name, companyId, context: 'compare' },
    req,
  });

  res.json({ value });
});

// POST /:companySlug/projects/:projectSlug/compare/sync  { sourceEnvId, targetEnvId, keys: [] }
router.post('/:companySlug/projects/:projectSlug/compare/sync', requireMember, async (req, res) => {
  const companyId = req.companyId;
  const { projectSlug } = req.params;
  const { sourceEnvId, targetEnvId, keys } = req.body;

  if (!sourceEnvId || !targetEnvId) {
    return res.status(400).json({ error: 'sourceEnvId and targetEnvId are required' });
  }
  if (sourceEnvId === targetEnvId) {
    return res.status(400).json({ error: 'Source and target environments must be different' });
  }
  if (!Array.isArray(keys) || keys.length === 0) {
    return res.status(400).json({ error: 'No keys selected to sync' });
  }

  const sourceEnv = await getCompanyEnvironment(companyId, projectSlug, sourceEnvId);
  const targetEnv = await getCompanyEnvironment(companyId, projectSlug, targetEnvId);
  if (!sourceEnv || !targetEnv) {
    return res.status(404).json({ error: 'Environment not found' });
  }

  const { data: sourceRows, error: sourceErr } = await supabase
    .from('env_variables')
    .select('*')
    .eq('environment_id', sourceEnv.id)
    .in('key', keys);

  if (sourceErr) {
    logger.error({ userId: req.user.userId, error: sourceErr.message }, 'Failed to load source variables for sync');
    return res.status(500).json({ error: sourceErr.message });
  }

  const foundKeys = new Set(sourceRows.map((r) => r.key));
  const missing = keys.filter((k) => !foundKeys.has(k));
  if (missing.length > 0) {
    return res.status(400).json({ error: `These keys no longer exist in the source environment: ${missing.join(', ')}` });
  }

  if (sourceEnv.is_zero_knowledge || targetEnv.is_zero_knowledge) {
    return res.status(400).json({ error: 'Zero-knowledge environments cannot be synced on the server.' });
  }

  // Sync touches plaintext of the source and writes into the target: gate if either is protected.
  if (await enforceStepUp(req, res, { env: sourceEnv.is_protected ? sourceEnv : targetEnv, action: 'sync_variables', companyId })) return;

  // Re-encrypt under the TARGET environment's own data key (ciphertext is bound to its environment).
  const plain = [];
  for (const r of sourceRows) plain.push(await decryptForEnv(sourceEnv.id, r.value_encrypted));
  const sealed = await encryptManyForEnv(targetEnv.id, plain);
  const rows = sourceRows.map((r, i) => ({
    environment_id: targetEnv.id,
    key: r.key,
    value_encrypted: sealed.values[i],
    key_version: sealed.key_version,
    is_secret: r.is_secret,
    updated_at: new Date().toISOString(),
  }));

  const { error: upsertErr } = await supabase
    .from('env_variables')
    .upsert(rows, { onConflict: 'environment_id,key' });

  if (upsertErr) {
    logger.error({ userId: req.user.userId, error: upsertErr.message }, 'Failed to sync variables');
    return res.status(500).json({ error: upsertErr.message });
  }

  // AUDIT: environments, keys, and actor — never values
  logAuditEvent({
    actorId: req.user.userId,
    action: SECRET_SYNCED,
    resourceType: 'environment',
    resourceId: targetEnv.id,
    metadata: { sourceEnv: sourceEnv.id, targetEnv: targetEnv.id, environmentName: targetEnv.name, keys, count: keys.length, companyId },
    req,
  });

  res.status(200).json({ synced: keys.length });
});

// PATCH .../environments/:envId  { is_protected }  (admin) - toggle step-up protection
router.patch('/:companySlug/projects/:projectSlug/environments/:envId', requireMember, requireAdmin, async (req, res) => {
  const { is_protected } = req.body;
  const companyId = req.companyId;
  const { projectSlug, envId } = req.params;
  if (typeof is_protected !== 'boolean') {
    return res.status(400).json({ error: 'is_protected must be true or false' });
  }
  const env = await getCompanyEnvironment(companyId, projectSlug, envId);
  if (!env) return res.status(404).json({ error: 'Environment not found' });

  // Removing protection is itself a security downgrade: require step-up.
  if (!is_protected && env.is_protected) {
    if (await enforceStepUp(req, res, { env, action: 'unprotect_environment', always: true, companyId })) return;
  }

  const { data, error } = await supabase
    .from('environments')
    .update({ is_protected })
    .eq('id', env.id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });

  logAuditEvent({
    actorId: req.user.userId,
    action: ENVIRONMENT_PROTECTION_CHANGED,
    resourceType: 'environment',
    resourceId: env.id,
    metadata: { environmentName: env.name, is_protected, companyId },
    req,
  });
  res.json({ environment: data });
});

// POST .../environments/:envId/rotate-key  (admin, always step-up) - rotate the environment's data key
router.post('/:companySlug/projects/:projectSlug/environments/:envId/rotate-key', requireMember, requireAdmin, async (req, res) => {
  const companyId = req.companyId;
  const { projectSlug, envId } = req.params;
  const env = await getCompanyEnvironment(companyId, projectSlug, envId);
  if (!env) return res.status(404).json({ error: 'Environment not found' });

  if (env.is_zero_knowledge) return res.status(400).json({ error: 'Zero-knowledge environments are rotated from your browser (zk-rotate).' });
  if (await enforceStepUp(req, res, { env, action: 'rotate_key', always: true, companyId })) return;

  try {
    const result = await rotateEnvironmentKey(env.id);
    logAuditEvent({
      actorId: req.user.userId,
      action: KEY_ROTATED,
      resourceType: 'environment',
      resourceId: env.id,
      metadata: {
        environmentName: env.name,
        oldVersion: result.oldVersion,
        newVersion: result.newVersion,
        reencrypted: result.reencrypted,
        companyId,
      },
      req,
    });
    res.json(result);
  } catch (err) {
    logger.error({ userId: req.user.userId, envId: env.id, error: err.message }, 'Key rotation failed');
    res.status(500).json({ error: 'Key rotation failed: ' + err.message });
  }
});

// GET .../environments/:envId/keys - key versions (metadata only, never key material)
router.get('/:companySlug/projects/:projectSlug/environments/:envId/keys', requireMember, async (req, res) => {
  const env = await getCompanyEnvironment(req.companyId, req.params.projectSlug, req.params.envId);
  if (!env) return res.status(404).json({ error: 'Environment not found' });
  try {
    res.json({ environment: env.name, is_protected: !!env.is_protected, keys: await getKeyInfo(env.id) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST .../environments/:envId/zk-rotate { wrappedDek, variables: [{ id, value }] }
// The OWNER's browser decrypts everything, generates a new data key, re-encrypts, and sends only ciphertext.
router.post('/:companySlug/projects/:projectSlug/environments/:envId/zk-rotate', requireMember, async (req, res) => {
  const companyId = req.companyId;
  const { projectSlug, envId } = req.params;
  const { wrappedDek, variables } = req.body;
  const env = await getCompanyEnvironment(companyId, projectSlug, envId);
  if (!env) return res.status(404).json({ error: 'Environment not found' });
  if (!env.is_zero_knowledge) return res.status(400).json({ error: 'Not a zero-knowledge environment' });
  if (env.zk_owner_id !== req.user.userId) return res.status(403).json({ error: 'Only the owner can rotate this environment' });
  if (await enforceStepUp(req, res, { env, action: 'rotate_key', always: true, companyId })) return;
  if (typeof wrappedDek !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(wrappedDek) || !Array.isArray(variables)) {
    return res.status(400).json({ error: 'wrappedDek and variables are required' });
  }
  const zkErr = checkZkWrite(env, req.user.userId, variables.map((v) => v.value));
  if (zkErr) return res.status(zkErr.status).json({ error: zkErr.error });

  const { data: keyRows } = await supabase.from('zk_environment_keys').select('key_version, is_active').eq('environment_id', env.id);
  const oldVersion = Math.max(0, ...(keyRows || []).map((k) => k.key_version));
  const newVersion = oldVersion + 1;
  const sentVersion = Number(String(variables[0]?.value || '').split(':')[1] || newVersion);
  if (variables.length && sentVersion !== newVersion) {
    return res.status(400).json({ error: `Ciphertext must use key version ${newVersion}` });
  }

  const { data: existing } = await supabase.from('env_variables').select('id').eq('environment_id', env.id);
  const ids = new Set((existing || []).map((v) => v.id));
  if (variables.length !== ids.size || !variables.every((v) => ids.has(v.id))) {
    return res.status(400).json({ error: 'Rotation must include every variable in the environment' });
  }

  const { error: insErr } = await supabase
    .from('zk_environment_keys')
    .insert({ environment_id: env.id, key_version: newVersion, wrapped_dek: wrappedDek, is_active: false });
  if (insErr) return res.status(500).json({ error: insErr.message });

  for (const v of variables) {
    const { error } = await supabase
      .from('env_variables')
      .update({ value_encrypted: v.value, key_version: newVersion, updated_at: new Date().toISOString() })
      .eq('id', v.id)
      .eq('environment_id', env.id);
    if (error) return res.status(500).json({ error: 'Rotation aborted: ' + error.message });
  }

  await supabase.from('zk_environment_keys').update({ is_active: false }).eq('environment_id', env.id).eq('is_active', true);
  await supabase.from('zk_environment_keys').update({ is_active: true }).eq('environment_id', env.id).eq('key_version', newVersion);
  await supabase
    .from('zk_environment_keys')
    .update({ wrapped_dek: null })
    .eq('environment_id', env.id)
    .eq('key_version', oldVersion);

  logAuditEvent({
    actorId: req.user.userId,
    action: KEY_ROTATED,
    resourceType: 'environment',
    resourceId: env.id,
    metadata: { environmentName: env.name, oldVersion, newVersion, reencrypted: variables.length, zeroKnowledge: true, companyId },
    req,
  });
  res.json({ oldVersion, newVersion, reencrypted: variables.length });
});

module.exports = router;
