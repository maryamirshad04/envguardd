import * as vault from '@/lib/vault';

const API_URL = process.env.NEXT_PUBLIC_API_URL || '';

// Environments known to be zero-knowledge (learned from the server's list response).
const zkEnvs = new Set();

// ---- Step-up authentication -------------------------------------------------
// Sensitive actions (protected environments, anomaly-flagged accounts) answer
// 403 { code: 'STEP_UP_REQUIRED' }. A handler registered by <StepUpProvider> asks the
// user to re-authenticate, stores a short-lived token, and the request is retried once.
let stepUpToken = null;
let stepUpExpiresAt = 0;
let stepUpHandler = null;

export function setStepUpHandler(fn) {
  stepUpHandler = fn;
}

export function setStepUpToken(token, expiresInSeconds) {
  stepUpToken = token;
  stepUpExpiresAt = Date.now() + expiresInSeconds * 1000;
}

function currentStepUpToken() {
  return stepUpToken && Date.now() < stepUpExpiresAt ? stepUpToken : null;
}

async function request(path, options = {}, retried = false) {
  const headers = { 'Content-Type': 'application/json', ...options.headers };
  const token = currentStepUpToken();
  if (token) headers['X-Step-Up-Token'] = token;

  const res = await fetch(`${API_URL}${path}`, { ...options, headers, credentials: 'include' });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 403 && data.code === 'STEP_UP_REQUIRED' && stepUpHandler && !retried) {
      await stepUpHandler(data); // rejects if the user cancels
      return request(path, options, true);
    }
    const err = new Error(data.error || 'Something went wrong');
    err.code = data.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

export const api = {
  signup: (email, password) =>
    request('/api/auth/signup', { method: 'POST', body: JSON.stringify({ email, password }) }),
  login: (email, password) =>
    request('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  logout: () => request('/api/auth/logout', { method: 'POST' }),
  me: () => request('/api/auth/me'),
  verifyLogin2fa: (tempToken, code) =>
    request('/api/auth/login/2fa', { method: 'POST', body: JSON.stringify({ tempToken, code }) }),
  updateEmail: (email) =>
    request('/api/auth/email', { method: 'PATCH', body: JSON.stringify({ email }) }),
  googleLogin: (credential) =>
    request('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential }) }),
  forgotPassword: (email) =>
    request('/api/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),
  resetPassword: (token, password) =>
    request('/api/auth/reset-password', { method: 'POST', body: JSON.stringify({ token, password }) }),
  verifyEmail: (token) =>
    request(`/api/auth/verify-email/${token}`, { method: 'GET' }),
  resendVerification: (email) =>
    request('/api/auth/resend-verification', { method: 'POST', body: JSON.stringify({ email }) }),

  twoFactor: {
    status: () => request('/api/auth/2fa/status'),
    setup: () => request('/api/auth/2fa/setup', { method: 'POST' }),
    verify: (code) => request('/api/auth/2fa/verify', { method: 'POST', body: JSON.stringify({ code }) }),
    disable: (password) =>
      request('/api/auth/2fa/disable', { method: 'POST', body: JSON.stringify({ password }) }),
    dismissPrompt: () => request('/api/auth/2fa/dismiss-prompt', { method: 'POST' }),
  },

  stepUp: {
    methods: () => request('/api/auth/step-up/methods'),
    password: (password) =>
      request('/api/auth/step-up/password', { method: 'POST', body: JSON.stringify({ password }) }),
    totp: (code) => request('/api/auth/step-up/totp', { method: 'POST', body: JSON.stringify({ code }) }),
    passkeyOptions: () => request('/api/auth/step-up/passkey/options', { method: 'POST' }),
    passkeyVerify: (response) =>
      request('/api/auth/step-up/passkey/verify', { method: 'POST', body: JSON.stringify({ response }) }),
  },

  vault: {
    status: () => request('/api/vault/status'),
    passkeys: () => request('/api/vault/passkeys'),
    material: () => request('/api/vault/material'),
    setup: (body) => request('/api/vault/setup', { method: 'POST', body: JSON.stringify(body) }),
  },

  cli: {
    approve: (code) => request('/api/auth/cli/approve', { method: 'POST', body: JSON.stringify({ code }) }),
  },

  companies: {
    list: () => request('/api/companies'),
    create: (name) => request('/api/companies', { method: 'POST', body: JSON.stringify({ name }) }),
    get: (companySlug) => request(`/api/companies/${companySlug}`),
    update: (companySlug, name) =>
      request(`/api/companies/${companySlug}`, { method: 'PATCH', body: JSON.stringify({ name }) }),
    remove: (companySlug) => request(`/api/companies/${companySlug}`, { method: 'DELETE' }),
    members: (companySlug) => request(`/api/companies/${companySlug}/members`),

    invites: {
      list: (companySlug) => request(`/api/companies/${companySlug}/invites`),
      create: (companySlug, email, role) =>
        request(`/api/companies/${companySlug}/invites`, {
          method: 'POST',
          body: JSON.stringify({ email, role }),
        }),
      revoke: (companySlug, inviteId) =>
        request(`/api/companies/${companySlug}/invites/${inviteId}`, { method: 'DELETE' }),
    },

    projects: {
      list: (companySlug) => request(`/api/companies/${companySlug}/projects`),
      create: (companySlug, name) =>
        request(`/api/companies/${companySlug}/projects`, { method: 'POST', body: JSON.stringify({ name }) }),
      get: (companySlug, projectSlug) => request(`/api/companies/${companySlug}/projects/${projectSlug}`),
      update: (companySlug, projectSlug, name) =>
        request(`/api/companies/${companySlug}/projects/${projectSlug}`, {
          method: 'PATCH',
          body: JSON.stringify({ name }),
        }),
      remove: (companySlug, projectSlug) =>
        request(`/api/companies/${companySlug}/projects/${projectSlug}`, { method: 'DELETE' }),

      createEnvironment: async (companySlug, projectSlug, name, { zeroKnowledge = false } = {}) => {
        const url = `/api/companies/${companySlug}/projects/${projectSlug}/environments`;
        if (!zeroKnowledge) return request(url, { method: 'POST', body: JSON.stringify({ name }) });
        // The data key is generated in THIS browser and only its wrapped form is sent.
        await vault.ensureUnlocked();
        const { wrappedDek, dek } = await vault.createDek();
        const res = await request(url, {
          method: 'POST',
          body: JSON.stringify({ name, zero_knowledge: true, wrappedDek }),
        });
        vault.cacheEnvironmentKey(res.environment.id, 1, dek);
        zkEnvs.add(res.environment.id);
        return res;
      },

      rotateZeroKnowledgeKey: async (companySlug, projectSlug, envId) => {
        const base = `/api/companies/${companySlug}/projects/${projectSlug}/environments/${envId}`;
        await vault.ensureUnlocked();
        const current = await api.companies.projects.listVariables(companySlug, projectSlug, envId); // decrypts in-browser
        const oldVersion = vault.activeVersion(envId);
        const newVersion = oldVersion + 1;
        const { wrappedDek, dek } = await vault.createDek();
        const variables = [];
        for (const v of current.variables) {
          variables.push({ id: v.id, value: await vault.encryptValue(envId, newVersion, v.value, dek) });
        }
        const res = await request(`${base}/zk-rotate`, { method: 'POST', body: JSON.stringify({ wrappedDek, variables }) });
        vault.cacheEnvironmentKey(envId, newVersion, dek);
        return res;
      },

      listVariables: async (companySlug, projectSlug, envId) => {
        const res = await request(`/api/companies/${companySlug}/projects/${projectSlug}/environments/${envId}/variables`);
        if (!res.zk) {
          zkEnvs.delete(envId);
          return res;
        }
        zkEnvs.add(envId);
        if (!res.zk.owner) {
          return { ...res, variables: res.variables.map((v) => ({ ...v, value: '' })) };
        }
        await vault.ensureUnlocked();
        await vault.loadEnvironmentKeys(envId, res.zk.keys);
        const variables = [];
        for (const v of res.variables) variables.push({ ...v, value: await vault.decryptValue(envId, v.value) });
        return { ...res, variables };
      },

      upsertVariable: async (companySlug, projectSlug, envId, key, value, isSecret = true) => {
        const url = `/api/companies/${companySlug}/projects/${projectSlug}/environments/${envId}/variables`;
        if (!zkEnvs.has(envId)) {
          return request(url, { method: 'POST', body: JSON.stringify({ key, value, is_secret: isSecret }) });
        }
        await vault.ensureUnlocked();
        const ct = await vault.encryptValue(envId, vault.activeVersion(envId), value);
        const res = await request(url, { method: 'POST', body: JSON.stringify({ key, value: ct, is_secret: isSecret }) });
        return { ...res, variable: { ...res.variable, value } };
      },

      importVariables: async (companySlug, projectSlug, envId, variables) => {
        const url = `/api/companies/${companySlug}/projects/${projectSlug}/environments/${envId}/variables/bulk`;
        if (!zkEnvs.has(envId)) return request(url, { method: 'POST', body: JSON.stringify({ variables }) });
        await vault.ensureUnlocked();
        const version = vault.activeVersion(envId);
        const sealed = [];
        for (const v of variables) sealed.push({ ...v, value: await vault.encryptValue(envId, version, v.value) });
        const res = await request(url, { method: 'POST', body: JSON.stringify({ variables: sealed }) });
        const plainByKey = Object.fromEntries(variables.map((v) => [v.key.trim(), v.value]));
        return { ...res, variables: res.variables.map((v) => ({ ...v, value: plainByKey[v.key] })) };
      },

      environmentKeys: (companySlug, projectSlug, envId) =>
        request(`/api/companies/${companySlug}/projects/${projectSlug}/environments/${envId}/keys`),

      setEnvironmentProtection: (companySlug, projectSlug, envId, isProtected) =>
        request(`/api/companies/${companySlug}/projects/${projectSlug}/environments/${envId}`, {
          method: 'PATCH',
          body: JSON.stringify({ is_protected: isProtected }),
        }),

      rotateEnvironmentKey: (companySlug, projectSlug, envId) =>
        request(`/api/companies/${companySlug}/projects/${projectSlug}/environments/${envId}/rotate-key`, {
          method: 'POST',
        }),

      deleteVariable: (companySlug, projectSlug, envId, varId) =>
        request(
          `/api/companies/${companySlug}/projects/${projectSlug}/environments/${envId}/variables/${varId}`,
          { method: 'DELETE' }
        ),
    },
  },

  invites: {
    get: (token) => request(`/api/invites/${token}`),
    accept: (token) => request(`/api/invites/${token}/accept`, { method: 'POST' }),
  },

  share: {
    create: (companyId, projectId, environmentId, expiryMinutes = 60, variableKeys = null, e2e = null) =>
      request('/api/share', {
        method: 'POST',
        body: JSON.stringify({ companyId, projectId, environmentId, expiryMinutes, variableKeys, e2e }),
      }),
    get: (token) => request(`/api/share/${token}`),
  },

  audit: {
  verify: (companySlug) => request(`/api/audit/${companySlug}/verify`),
  list: (companySlug, { page = 1, pageSize = 15, q = '', action = '' } = {}) => {
    const params = new URLSearchParams({ page, pageSize });
    if (q) params.set('q', q);
    if (action && action !== 'all') params.set('action', action);
    return request(`/api/audit/${companySlug}?${params.toString()}`);
  },
},

  compare: {
  get: (companySlug, projectSlug, { source, target, page = 1, pageSize = 15, q = '', status = 'all' }) => {
    const params = new URLSearchParams({ source, target, page, pageSize });
    if (q) params.set('q', q);
    if (status && status !== 'all') params.set('status', status);
    return request(`/api/companies/${companySlug}/projects/${projectSlug}/compare?${params.toString()}`);
  },
  reveal: (companySlug, projectSlug, environmentId, varId) =>
    request(`/api/companies/${companySlug}/projects/${projectSlug}/compare/reveal`, {
      method: 'POST',
      body: JSON.stringify({ environmentId, varId }),
    }),
  sync: (companySlug, projectSlug, sourceEnvId, targetEnvId, keys) =>
    request(`/api/companies/${companySlug}/projects/${projectSlug}/compare/sync`, {
      method: 'POST',
      body: JSON.stringify({ sourceEnvId, targetEnvId, keys }),
    }),
},

passkeys: {
    registerOptions: () => request('/api/auth/passkey/register/options', { method: 'POST' }),
    registerVerify: (response, name) =>
      request('/api/auth/passkey/register/verify', {
        method: 'POST',
        body: JSON.stringify({ response, name }),
      }),
    status: (email) =>
      request('/api/auth/passkey/status', { method: 'POST', body: JSON.stringify({ email }) }),
    loginOptions: (email) =>
      request('/api/auth/passkey/login/options', { method: 'POST', body: JSON.stringify({ email }) }),
    loginVerify: (response) =>
      request('/api/auth/passkey/login/verify', { method: 'POST', body: JSON.stringify({ response }) }),
    list: () => request('/api/auth/passkey/list'),
    remove: (id) => request(`/api/auth/passkey/${id}`, { method: 'DELETE' }),
  },
};