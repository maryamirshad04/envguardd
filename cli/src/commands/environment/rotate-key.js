const api = require('../../api');
const config = require('../../config');
const { resolveEnvironmentId } = require('../../utils');

// `envguard environment rotate-key [name]` - rotate the data-encryption key of one environment.
module.exports = async function rotateKey(name) {
  try {
    const company = config.getSelectedCompany();
    const project = config.getSelectedProject();
    if (!company || !project) {
      console.error('Please select a company and project first.');
      return;
    }
    const target = name || config.getSelectedEnvironment();
    if (!target) {
      console.error('Provide an environment name or select one first.');
      return;
    }
    const envId = await resolveEnvironmentId(company, project, target);
    if (!envId) {
      console.error(`Environment "${target}" not found.`);
      return;
    }

    const res = await api.post(`/companies/${company}/projects/${project}/environments/${envId}/rotate-key`);
    const { oldVersion, newVersion, reencrypted } = res.data;
    console.log(`✔ Key rotated: v${oldVersion} → v${newVersion}`);
    console.log(`  ${reencrypted} variable(s) re-encrypted. The old key has been destroyed.`);
  } catch (err) {
    console.error('Failed to rotate key:', err.response?.data?.error || err.message);
    process.exitCode = 1;
  }
};
