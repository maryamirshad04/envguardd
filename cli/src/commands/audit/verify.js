const api = require('../../api');
const config = require('../../config');
const { verifyChain } = require('../../auditChain');

/**
 * `envguard audit verify`
 * Downloads the raw audit chain for the selected company and recomputes EVERY hash
 * locally, so the verdict does not depend on the server telling the truth.
 * It also remembers the last verified head: if a later run finds fewer entries or a
 * different hash at the remembered position, history was truncated or rewritten.
 */
module.exports = async function verifyAudit() {
  try {
    const company = config.getSelectedCompany();
    if (!company) {
      console.error('Please select a company first: `envguard company select <slug>`');
      return;
    }

    const entries = [];
    let after = 0;
    for (;;) {
      const res = await api.get(`/audit/${company}/chain`, { params: { after, limit: 500 } });
      entries.push(...res.data.entries);
      if (!res.data.hasMore) break;
      after = entries[entries.length - 1].seq;
    }

    const result = verifyChain(entries);
    if (!result.valid) {
      console.error(`\n✖ AUDIT LOG TAMPERING DETECTED (company: ${company})`);
      console.error(`  Entry ${result.brokenAt}: ${result.reason}`);
      process.exitCode = 2;
      return;
    }

    // Compare with the head we saw last time (detects deleted tail / rewritten history).
    const cfg = config.readConfig();
    const seen = (cfg.auditHeads || {})[company];
    if (seen) {
      const atSeen = entries.find((e) => Number(e.seq) === seen.seq);
      if (!atSeen || atSeen.entry_hash !== seen.hash) {
        console.error(`\n✖ HISTORY CHANGED since the last verification (entry ${seen.seq} is ${atSeen ? 'different' : 'missing'}).`);
        console.error('  The chain is internally consistent, but it no longer matches what you verified before.');
        process.exitCode = 2;
        return;
      }
    }

    config.updateConfig({
      auditHeads: { ...(cfg.auditHeads || {}), [company]: { seq: result.headSeq, hash: result.headHash } },
    });

    console.log(`\n✔ Audit log intact: ${result.checked} entries verified (company: ${company})`);
    console.log(`  Head #${result.headSeq}: ${result.headHash}`);
    console.log('  (Saved locally. Future runs will detect if this history is ever shortened or rewritten.)');
  } catch (err) {
    console.error('Failed to verify audit log:', err.response?.data?.error || err.message);
    process.exitCode = 1;
  }
};
