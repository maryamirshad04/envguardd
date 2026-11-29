'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { startAuthentication } from '@simplewebauthn/browser';
import { api, setStepUpHandler, setStepUpToken } from '@/lib/api';
import Modal from '@/components/Modal';
import Alert from '@/components/Alert';
import Spinner from '@/components/Spinner';

const REASONS = {
  protected_environment: 'This environment is protected.',
  anomaly_detected: 'Unusual activity was detected on your account.',
  sensitive_action: 'This is a sensitive action.',
};

/**
 * Mount once inside the dashboard. Any API call answered with STEP_UP_REQUIRED opens this
 * dialog; once the user re-authenticates the original request is retried automatically.
 */
export default function StepUpProvider({ children }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [methods, setMethods] = useState(null);
  const [mode, setMode] = useState(null);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(null);

  const handler = useCallback((info) => {
    return new Promise((resolve, reject) => {
      pending.current = { resolve, reject };
      setReason(REASONS[info.reason] || REASONS.sensitive_action);
      setError('');
      setValue('');
      setMode(null);
      setMethods(null);
      setOpen(true);
      api.stepUp
        .methods()
        .then((m) => {
          setMethods(m);
          setMode(m.passkey ? 'passkey' : m.totp ? 'totp' : m.password ? 'password' : null);
        })
        .catch((e) => setError(e.message));
    });
  }, []);

  useEffect(() => {
    setStepUpHandler(handler);
    return () => setStepUpHandler(null);
  }, [handler]);

  function finish(res) {
    setStepUpToken(res.stepUpToken, res.expiresIn);
    setOpen(false);
    pending.current?.resolve();
    pending.current = null;
  }

  const cancel = useCallback(() => {
    setOpen(false);
    pending.current?.reject(new Error('Re-authentication cancelled'));
    pending.current = null;
  }, []);

  async function submit(e) {
    e?.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (mode === 'passkey') {
        const options = await api.stepUp.passkeyOptions();
        const response = await startAuthentication({ optionsJSON: options });
        finish(await api.stepUp.passkeyVerify(response));
      } else if (mode === 'totp') {
        finish(await api.stepUp.totp(value));
      } else if (mode === 'password') {
        finish(await api.stepUp.password(value));
      }
    } catch (err) {
      setError(err.message || 'Verification failed');
    } finally {
      setBusy(false);
    }
  }

  const available = methods ? ['passkey', 'totp', 'password'].filter((m) => methods[m]) : [];

  return (
    <>
      {children}
      <Modal open={open} onClose={cancel} title="Confirm it's you">
        <form onSubmit={submit} className="space-y-4">
          <p className="text-sm text-mist">{reason} Please verify again to continue.</p>

          {!methods && !error && <Spinner className="h-5 w-5" />}

          {available.length > 1 && (
            <div className="flex gap-2">
              {available.map((m) => (
                <button
                  type="button"
                  key={m}
                  onClick={() => {
                    setMode(m);
                    setValue('');
                    setError('');
                  }}
                  className={`rounded-sm border px-3 py-1 text-xs ${
                    mode === m ? 'border-signal text-signal' : 'border-line text-mist hover:text-paper'
                  }`}
                >
                  {m === 'totp' ? 'Authenticator code' : m === 'passkey' ? 'Passkey' : 'Password'}
                </button>
              ))}
            </div>
          )}

          {mode === 'totp' && (
            <input
              autoFocus
              inputMode="numeric"
              maxLength={6}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="6-digit code"
              className="w-full rounded-sm border border-line bg-ink px-3 py-2 text-sm text-paper"
            />
          )}
          {mode === 'password' && (
            <input
              autoFocus
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="Your password"
              className="w-full rounded-sm border border-line bg-ink px-3 py-2 text-sm text-paper"
            />
          )}
          {mode === 'passkey' && (
            <p className="text-xs text-mist">You will be asked to use your passkey / security key.</p>
          )}
          {methods && !mode && (
            <Alert variant="error">No verification method is available on this account.</Alert>
          )}

          {error && <Alert variant="error">{error}</Alert>}

          <button
            type="submit"
            disabled={busy || !mode || (mode !== 'passkey' && !value)}
            className="flex w-full items-center justify-center gap-2 rounded-sm bg-signal px-4 py-2 text-sm font-medium text-ink hover:bg-signal/90 disabled:opacity-50"
          >
            {busy ? <Spinner className="h-4 w-4" /> : 'Verify'}
          </button>
        </form>
      </Modal>
    </>
  );
}
