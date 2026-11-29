const { performStepUp } = require('../api');

// `envguard stepup` - re-authenticate ahead of time (valid for 5 minutes)
module.exports = async function stepup() {
  try {
    await performStepUp('sensitive_action');
  } catch (err) {
    console.error('Step-up failed:', err.response?.data?.error || err.message);
    process.exitCode = 1;
  }
};
