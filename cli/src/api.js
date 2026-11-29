const axios = require('axios');
const inquirer = require('inquirer');
const config = require('./config');

const API_URL = process.env.ENVGUARD_API_URL || 'https://env-guard-iota.vercel.app/api';

const api = axios.create({
  baseURL: API_URL,
  withCredentials: false,
});

api.interceptors.request.use((req) => {
  const token = config.getToken();
  if (token) {
    req.headers.Authorization = `Bearer ${token}`;
  }
  const stepUp = config.getStepUpToken();
  if (stepUp) {
    req.headers['X-Step-Up-Token'] = stepUp;
  }
  return req;
});

// Ask the user to re-authenticate (TOTP code or password) and store the short-lived step-up token.
async function performStepUp(reason) {
  const messages = {
    protected_environment: 'This environment is protected.',
    anomaly_detected: 'Unusual activity was detected on your account.',
    sensitive_action: 'This is a sensitive action.',
  };
  console.error(`\n🔐 ${messages[reason] || messages.sensitive_action} Re-authentication required.`);

  const { data: methods } = await axios.get(`${API_URL}/auth/step-up/methods`, {
    headers: { Authorization: `Bearer ${config.getToken()}` },
  });

  const choices = [];
  if (methods.totp) choices.push({ name: 'Authenticator app code (TOTP)', value: 'totp' });
  if (methods.password) choices.push({ name: 'Account password', value: 'password' });
  if (choices.length === 0) {
    throw new Error(
      'No CLI-compatible step-up method on this account. Enable two-factor authentication or set a password in the web dashboard (passkeys can only be used in the browser).'
    );
  }

  const { method } = choices.length === 1
    ? { method: choices[0].value }
    : await inquirer.prompt({ type: 'list', name: 'method', message: 'Verify with:', choices });

  const { secret } = await inquirer.prompt({
    type: 'password',
    name: 'secret',
    mask: '*',
    message: method === 'totp' ? '6-digit code:' : 'Password:',
  });

  const body = method === 'totp' ? { code: secret } : { password: secret };
  const { data } = await axios.post(`${API_URL}/auth/step-up/${method}`, body, {
    headers: { Authorization: `Bearer ${config.getToken()}` },
  });
  config.setStepUpToken(data.stepUpToken, data.expiresIn);
  console.error('✔ Verified.\n');
}

api.interceptors.response.use(
  (res) => res,
  async (err) => {
    if (err.response?.status === 401) {
      console.error('Session expired. Please run `envguard login` again.');
      config.clearConfig();
    }
    const original = err.config;
    if (
      err.response?.status === 403 &&
      err.response.data?.code === 'STEP_UP_REQUIRED' &&
      original &&
      !original._stepUpRetried
    ) {
      original._stepUpRetried = true;
      try {
        await performStepUp(err.response.data.reason);
      } catch (e) {
        const msg = e.response?.data?.error || e.message;
        return Promise.reject(Object.assign(err, { message: `Step-up failed: ${msg}` }));
      }
      return api(original);
    }
    return Promise.reject(err);
  }
);

module.exports = api;
module.exports.performStepUp = performStepUp;
