'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import Alert from '@/components/Alert';
import Modal from '@/components/Modal';
import Spinner from '@/components/Spinner';

/**
 * Per-environment security controls (admins):
 *  - Protect / unprotect: protected environments require step-up (re-authentication) to read or change secrets.
 *  - Rotate key: new data-encryption key, all variables re-encrypted, old key destroyed.
 */
export default function EnvSecurityPanel({ companySlug, projectSlug, env }) {
  const [isProtected, setIsProtected] = useState(!!env?.is_protected);
  const [keyInfo, setKeyInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    setIsProtected(!!env?.is_protected);
    setMessage('');
    setError('');
  }, [env?.id, env?.is_protected]);

  useEffect(() => {
    if (!env?.id) return;
    let cancelled = false;
    api.companies.projects
      .environmentKeys(companySlug, projectSlug, env.id)
      .then((res) => !cancelled && setKeyInfo(res))
      .catch(() => !cancelled && setKeyInfo(null));
    return () => {
      cancelled = true;
    };
  }, [companySlug, projectSlug, env?.id, message]);

  if (!env) return null;

  const activeKey = keyInfo?.keys?.find((k) => k.is_active);

  async function toggleProtection() {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await api.companies.projects.setEnvironmentProtection(companySlug, projectSlug, env.id, !isProtected);
      setIsProtected(!isProtected);
      setMessage(!isProtected ? 'Environment is now protected.' : 'Protection removed.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function rotate() {
    setConfirmRotate(false);
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const r = env.is_zero_knowledge
        ? await api.companies.projects.rotateZeroKnowledgeKey(companySlug, projectSlug, env.id)
        : await api.companies.projects.rotateEnvironmentKey(companySlug, projectSlug, env.id);
      setMessage(`Key rotated v${r.oldVersion} → v${r.newVersion}. ${r.reencrypted} variable(s) re-encrypted; old key destroyed.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-tour="proj-security" className="mt-4 rounded-sm border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span
            className={`rounded-sm px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide ${
              isProtected ? 'bg-signal/15 text-signal' : 'border border-line text-mist'
            }`}
          >
            {isProtected ? '🔒 Protected' : 'Unprotected'}
          </span>
          {env.is_zero_knowledge && (
            <span className="rounded-sm bg-signal/15 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide text-signal">🔐 Zero-knowledge</span>
          )}
          <span className="text-xs text-mist">
            {isProtected
              ? 'Reading or changing secrets here needs re-authentication (step-up).'
              : 'Anyone with access can read secrets here without re-authenticating.'}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {activeKey && (
            <span className="font-mono text-[11px] text-mist" title="Data-encryption key version for this environment">
              key v{activeKey.key_version}
            </span>
          )}
          <button
            onClick={toggleProtection}
            disabled={busy}
            className="rounded-sm border border-line px-3 py-1.5 text-xs text-mist hover:border-signal/40 hover:text-paper disabled:opacity-50"
          >
            {isProtected ? 'Remove protection' : 'Protect environment'}
          </button>
          <button
            onClick={() => setConfirmRotate(true)}
            disabled={busy}
            className="flex items-center gap-2 rounded-sm border border-line px-3 py-1.5 text-xs text-mist hover:border-signal/40 hover:text-paper disabled:opacity-50"
          >
            {busy && <Spinner className="h-3 w-3" />}
            Rotate key
          </button>
        </div>
      </div>

      {message && <Alert variant="success" className="mt-3">{message}</Alert>}
      {error && <Alert variant="error" className="mt-3">{error}</Alert>}

      <Modal open={confirmRotate} onClose={() => setConfirmRotate(false)} title="Rotate encryption key?">
        <p className="text-sm text-mist">
          A brand-new key will be generated for <span className="font-mono text-paper">{env.name}</span> and every
          variable re-encrypted with it. The old key is destroyed. You'll be asked to re-authenticate.
        </p>
        <div className="mt-4 flex gap-2">
          <button onClick={rotate} className="flex-1 rounded-sm bg-signal px-4 py-2 text-sm font-medium text-ink hover:bg-signal/90">
            Rotate now
          </button>
          <button onClick={() => setConfirmRotate(false)} className="rounded-sm border border-line px-4 py-2 text-sm text-mist hover:text-paper">
            Cancel
          </button>
        </div>
      </Modal>
    </div>
  );
}
