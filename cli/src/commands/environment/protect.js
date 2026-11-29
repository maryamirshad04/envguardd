const api = require('../../api');
const config = require('../../config');
const { resolveEnvironmentId } = require('../../utils');

// `envguard environment protect <name>` / `unprotect <name>`
function make(isProtected) {
  return async function setProtection(name) {
    try {
      const company = config.getSelectedCompany();
      const project = config.getSelectedProject();
      if (!company || !project) {
        console.error('Please select a company and project first.');
        return;
      }
      const envId = await resolveEnvironmentId(company, project, name);
      if (!envId) {
        console.error(`Environment "${name}" not found.`);
        return;
      }
      await api.patch(`/companies/${company}/projects/${project}/environments/${envId}`, {
        is_protected: isProtected,
      });
      console.log(
        isProtected
          ? `✔ "${name}" is now protected: reading or changing its secrets requires step-up authentication.`
          : `✔ Protection removed from "${name}".`
      );
    } catch (err) {
      console.error('Failed to update protection:', err.response?.data?.error || err.message);
      process.exitCode = 1;
    }
  };
}

module.exports = { protect: make(true), unprotect: make(false) };
