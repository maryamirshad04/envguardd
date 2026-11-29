'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import * as vault from '@/lib/vault';
import Modal from '@/components/Modal';
import Alert from '@/components/Alert';
import Spinner from '@/components/Spinner';

/**
 * Handles the zero-knowledge vault dialogs:
 *  - first use  -> set up a vault (passkey PRF, or password fallback)
 *  - later uses -> unlock it (touch the passkey, or enter the vault password)
 * Keys never leave the browser; closing the tab locks the vault.
 */
export default function VaultProvider({ children }) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState('loading'); // loading | setup | unlock
  const [kind, setKind] = useState(null); // existing vault kind
  const [passkeys, setPasskeys] = useState([]);
  const [choice, setChoice] = useState('prf'); // setup choice
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(null);

  const handler = useCallback(() => {
    return new Promise((resolve, reject) => {
      pending.current = { resolve, reject };
      setError('');
      setPassword('');
      setConfirm('');
      setPhase('loading');
      setOpen(true);
      Promise.all([api.vault.status(), api.vault.passkeys()])
        .then(([status, pk]) => {
          setPasskeys(pk.passkeys || []);
          if (status.configured) {
            setKind(status.kind);
            setPhase('unlock');
          } else {
            setChoice(vault.webauthnAvailable() && (pk.passkeys || []).length > 0 ? 'prf' : 'password');
            setPhase('setup');
          }
        })
        .catch((e) => setError(e.message));
    });
  }, []);

  useEffect(() => {
    vault.setUnlockHandler(handler);
    return () => vault.setUnlockHandler(null);
  }, [handler]);

  const done = () => {
    setOpen(false);
    pending.current?.resolve();
    pending.current = null;
  };
  const cancel = useCallback(() => {
    setOpen(false);
    pending.current?.reject(new Error('Vault unlock cancelled'));
    pending.current = null;
  }, []);

  async function submit(e) {
    e?.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (phase === 'unlock') {
        const material = await api.vault.material();
        await vault.unlockVault(material, password);
        return done();
      }
      // setup
      if (choice === 'password') {
        if (password.length < 10) throw new Error('Use a vault password of at least 10 characters (it is separate from your login password).');
        if (password !== confirm) throw new Error('Passwords do not match');
        const m = await vault.createVault({ kind: 'password', password });
        await api.vault.setup(m);
      } else {
        const m = await vault.createVault({ kind: 'prf', credentialId: passkeys[0].credential_id });
        await api.vault.setup(m);
      }
      done();
    } catch (err) {
      vault.lock();
      setError(err.message || 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }

  const isPrf = phase === 'unlock' ? kind === 'prf' : choice === 'prf';

  return (
    <>
      {children}
      <Modal open={open} onClose={cancel} title={phase === 'setup' ? 'Set up your zero-knowledge vault' : 'Unlock your vault'}>
        <form onSubmit={submit} className="space-y-4">
          {phase === 'loading' && !error && <Spinner className="h-5 w-5" />}

          {phase === 'setup' && (
            <>
              <p className="text-sm text-mist">
                Zero-knowledge environments are encrypted in your browser. The key is protected by your passkey, so the server and anyone
                who steals the database can never read your secrets.
              </p>
              <div className="space-y-2">
                <label className={`flex items-start gap-2 rounded-sm border p-3 text-sm ${choice === 'prf' ? 'border-signal' : 'border-line'} ${passkeys.length === 0 ? 'opacity-50' : ''}`}>
                  <input type="radio" disabled={passkeys.length === 0} checked={choice === 'prf'} onChange={() => setChoice('prf')} className="mt-1 accent-signal" />
                  <span>
                    <span className="text-paper">Passkey (WebAuthn PRF) — recommended</span>
                    <br />
                    <span className="text-xs text-mist">
                      {passkeys.length === 0
                        ? 'Register a passkey first (hardware security key or PRF-capable passkey).'
                        : 'The key is bound to your hardware authenticator.'}
                    </span>
                  </span>
                </label>
                <label className={`flex items-start gap-2 rounded-sm border p-3 text-sm ${choice === 'password' ? 'border-signal' : 'border-line'}`}>
                  <input type="radio" checked={choice === 'password'} onChange={() => setChoice('password')} className="mt-1 accent-signal" />
                  <span>
                    <span className="text-paper">Vault password — fallback</span>
                    <br />
                    <span className="text-xs text-mist">For authenticators without PRF. Weaker: protected only by this password. If you forget it, the data cannot be recovered.</span>
                  </span>
                </label>
              </div>
            </>
          )}

          {phase === 'unlock' && (
            <p className="text-sm text-mist">
              {kind === 'prf' ? 'Touch your passkey / security key to unlock the vault.' : 'Enter your vault password to unlock.'}
            </p>
          )}

          {(phase === 'unlock' || phase === 'setup') && !isPrf && (
            <>
              <input
                type="password"
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Vault password"
                className="w-full rounded-sm border border-line bg-ink px-3 py-2 text-sm text-paper"
              />
              {phase === 'setup' && (
                <input
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  placeholder="Confirm vault password"
                  className="w-full rounded-sm border border-line bg-ink px-3 py-2 text-sm text-paper"
                />
              )}
            </>
          )}

          {error && <Alert variant="error">{error}</Alert>}

          {phase !== 'loading' && (
            <button
              type="submit"
              disabled={busy}
              className="flex w-full items-center justify-center gap-2 rounded-sm bg-signal px-4 py-2 text-sm font-medium text-ink hover:bg-signal/90 disabled:opacity-50"
            >
              {busy ? <Spinner className="h-4 w-4" /> : phase === 'setup' ? 'Create vault' : 'Unlock'}
            </button>
          )}
        </form>
      </Modal>
    </>
  );
}
