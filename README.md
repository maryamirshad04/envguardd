<div align="center">

# 🔐 EnvGuard

### A zero-knowledge secrets manager for teams: *stop pasting `.env` files into Slack.*

![Node](https://img.shields.io/badge/node-18%2B-339933?logo=node.js&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-14-000?logo=next.js)
![Supabase](https://img.shields.io/badge/Supabase-PostgreSQL-3ECF8E?logo=supabase&logoColor=white)
![WebAuthn](https://img.shields.io/badge/WebAuthn-PRF-4285F4)
![AES-256-GCM](https://img.shields.io/badge/AES--256--GCM-envelope-critical)
![Tests](https://img.shields.io/badge/tests-200%20server%20%2B%20client%20crypto-brightgreen)

<img src="docs/images/architecture.svg" alt="EnvGuard architecture" width="100%"/>

</div>

---

## Table of contents

1. [What problem does it solve?](#1-what-problem-does-it-solve)
2. [Security features at a glance](#2-security-features-at-a-glance)
3. [How it works](#3-how-it-works)
4. [Threat model: attack → defence → proof](#4-threat-model-attack--defence--proof)
5. [AI anomaly detection](#5-ai-anomaly-detection)
6. [Tech stack](#6-tech-stack)
7. [Getting started](#7-getting-started)
8. [Using the web app](#8-using-the-web-app)
9. [CLI reference](#9-cli-reference)
10. [Testing](#10-testing)
11. [Project structure](#11-project-structure)
12. [Honest limitations](#12-honest-limitations)

---

## 1. What problem does it solve?

Teams share secrets (API keys, database passwords) by pasting `.env` files into chat or email. Those copies are never rotated, can't be revoked, and nobody can say who accessed what. Even dedicated secrets managers usually **trust the server completely**: if the server, its database, or an admin account is compromised, *every* secret leaks at once, and the audit log can be quietly edited.

EnvGuard is built so that:

| Principle | How |
|---|---|
| **Confidentiality doesn't depend on the server** | Zero-knowledge environments are encrypted in the browser with a key bound to your hardware passkey (WebAuthn **PRF**). |
| **A leaked key has a small blast radius** | Envelope encryption: a separate data key per environment, rotatable in one click / one CLI command. |
| **History can't be rewritten silently** | Hash-chained, append-only audit log with an independent verifier. |
| **A stolen session isn't enough** | Step-up re-authentication for protected environments and sensitive actions. |
| **Strange behaviour is noticed** | An Isolation Forest model scores audit **metadata** and forces step-up when something looks off. |

---

## 2. Security features at a glance

| # | Feature | Where to find it |
|---|---|---|
| 1 | **Zero-knowledge vault** bound to a WebAuthn PRF passkey (password fallback, clearly labelled) | Tick *Zero-knowledge* when creating an environment |
| 2 | **Envelope encryption**: separate AES-256-GCM data key per environment, wrapped by a master key | Automatic for every normal environment |
| 3 | **Key rotation** (re-encrypt everything, destroy the old key) | *Rotate key* button · `envguard environment rotate-key` |
| 4 | **Hash-chained audit log** + verifier | *Verify log integrity* button · `envguard audit verify` |
| 5 | **Step-up authentication** (passkey / TOTP / password) | Popup on protected environments |
| 6 | **Protected environments** (production protected by default) | *Protect / Remove protection* button · `envguard environment protect` |
| 7 | **One-time self-destructing share links**, encrypted in the browser (key lives in the `#fragment`, never sent to the server) | *Generate link* |
| 8 | **AI anomaly detection** → requires step-up when flagged | Runs automatically (see [§5](#5-ai-anomaly-detection)) |
| 9 | **Hardening**: rate limiting, security headers, input validation, no raw SQL | Automatic |

Plus the original features: companies/projects/environments, RBAC (admin/member), invites, Google login, passkey login, TOTP 2FA, `.env` import/export, environment compare & sync, full CLI.

---

## 3. How it works

### Key hierarchy (zero-knowledge environments)

<img src="docs/images/key-hierarchy.svg" alt="Key hierarchy" width="100%"/>

The server stores **only** the wrapped vault key, wrapped data keys and ciphertext. Without your authenticator it cannot unwrap anything. A database leak, a malicious server or a rogue administrator learns nothing.

### Writing a zero-knowledge secret

```mermaid
sequenceDiagram
    autonumber
    actor U as You
    participant B as Browser (Web Crypto)
    participant A as Authenticator (passkey)
    participant S as API server
    participant D as Supabase DB

    U->>B: Unlock vault
    B->>A: navigator.credentials.get(prf.eval = salt)
    A-->>B: PRF secret (never leaves device)
    B->>B: KEK = HKDF(PRF) → unwrap Vault Key → unwrap env DEK
    U->>B: API_KEY = sk_live_…
    B->>B: AES-256-GCM encrypt (AAD = env id) → zk1:ver:iv:ct
    B->>S: POST variable (ciphertext only)
    S->>S: reject anything that is not zk1:… ciphertext
    S->>D: store ciphertext + hash-chained audit entry
    Note over S,D: The server never sees plaintext or any raw key
```

### Reading a protected environment

```mermaid
sequenceDiagram
    autonumber
    actor U as You
    participant W as Web app / CLI
    participant S as API server
    participant AI as EnvGuard AI

    U->>W: Open production
    W->>S: GET variables (session cookie)
    S-->>W: 403 STEP_UP_REQUIRED
    W->>U: "Confirm it's you"
    U->>W: passkey / TOTP / password
    W->>S: verify → short-lived step-up token (5 min)
    W->>S: GET variables + X-Step-Up-Token
    S-->>W: values
    S->>S: append audit entry (hash chain)
    S-)AI: event metadata only (who, when, env, IP)
    AI--)S: risk score, anomalous → flag user
    Note over S: Flagged users must step up again, even on development
```

### Audit log hash chain

```mermaid
flowchart LR
    G["GENESIS<br/>000…0"] --> E1["Entry 1<br/>prev = 000…0<br/>hash = H(entry1)"]
    E1 --> E2["Entry 2<br/>prev = hash1<br/>hash = H(entry2)"]
    E2 --> E3["Entry 3<br/>prev = hash2<br/>hash = H(entry3)"]
    E3 --> E4["…"]
    style E2 fill:#fee2e2,stroke:#dc2626
```

Edit entry 2 → its hash changes → entry 3's `prev` no longer matches → **verification fails at entry 2**. Delete a row → sequence gap → fails. The database additionally blocks `UPDATE`/`DELETE` on `audit_logs` with a trigger. The CLI verifier recomputes every hash on **your** machine and remembers the last head it saw, so it also detects a truncated or rewritten history.

---

## 4. Threat model: attack → defence → proof

Every row maps to automated tests (`npx jest`) you can run yourself.

| Threat | Defence | Proven by |
|---|---|---|
| **Database leak** | Ciphertext + wrapped keys only; AES-256-GCM with a key per environment | `integration/zeroTrust.test.js`, `integration/zeroKnowledge.test.js` |
| **Malicious / curious server or admin** | Zero-knowledge environments: server rejects plaintext, can't decrypt, can't unwrap the vault key | `integration/zeroKnowledge.test.js` (“REFUSES plaintext writes”, “even if asked, … throws”) |
| **Stolen session cookie** | Step-up required for protected environments / key rotation / sharing | `integration/zeroTrust.test.js` (“blocks reading a protected environment …”) |
| **Compromised data key** | Per-environment keys; one-click rotation destroys the old key | `utils/envelope.test.js`, rotation tests |
| **Ciphertext swapped between environments** | AES-GCM AAD binds ciphertext to its environment id | `utils/envelope.test.js`, `client/__tests__/lib/vault.test.js` |
| **Tampered / deleted audit record** | Hash chain + append-only trigger + independent CLI verifier | `utils/auditChain.test.js`, `integration/zeroTrust.test.js` |
| **Insider scraping production at 3 a.m.** | Isolation Forest flags it → step-up required | `integration/zeroTrust.test.js`, `envguard_ai/demo_scenarios.py` |
| **Share link intercepted** | One-time, expiring, key in URL fragment, atomic single-use claim | `integration/zeroTrust.test.js` (“can be opened exactly once”) |
| **Brute force / credential stuffing** | Rate limiting (429 after 20 attempts), bcrypt, TOTP | manual: 22 bad logins → `429` |
| **SQL / NoSQL injection, malformed input** | No raw SQL (parameterised client); type-checked inputs; global error handler | manual pen-test; found & fixed a crash on object-typed email |
| **Clickjacking, MIME sniffing** | `helmet` security headers | `curl -I /api/health` |

---

## 5. AI anomaly detection

A scikit-learn **Isolation Forest** trained on 37 k simulated audit events (50 users, 90 days, 6 attack archetypes).

**Inputs: metadata only, never secret values or keys**

| Field | Example |
|---|---|
| user | `u1` |
| time | `2026-11-28T03:00` |
| event type | read / create / delete / rotate / share |
| environment | `production` |
| IP | `185.220.101.7` |
| status | `SUCCESS` / `STEP_UP_FAILED` |

These become **15 features**: activity in the last 1 h / 24 h, production share, user's own production history, divergence from habit, after-hours, weekend, hour (sin/cos), sensitive operation, reads in the last 5 min, failed step-ups, distinct IPs, activity z-score.

**Output:** risk score 0-100 and the reasons. Flagged → the user's next sensitive action requires step-up (and the flag is recorded in the audit chain).

| Metric (held-out) | Value |
|---|---|
| ROC-AUC | 0.969 |
| Precision / Recall | 0.68 / 0.69 |

> ⚠️ The training data is **synthetic**. A real deployment should retrain on real logs. Because precision is ~68 %, a flag triggers *re-verification*, never an automatic block.

**Try it without waiting for an attack:**

```bash
python -m envguard_ai.demo_scenarios        # scores 4 scenarios, prints reasons
# live end-to-end (needs DEMO_MODE=true on the server):
POST /api/demo/simulate-attack              # flags your account → next read asks for step-up
```

---

## 6. Tech stack

| Layer | Technology |
|---|---|
| Frontend | Next.js 14, React 18, Tailwind CSS, Web Crypto API |
| Backend | Node.js, Express, Pino logging, helmet, express-rate-limit |
| Database | Supabase (PostgreSQL) |
| Auth | JWT, bcrypt, Google OAuth, otplib (TOTP), `@simplewebauthn` (passkeys + PRF) |
| Crypto | AES-256-GCM, HKDF, PBKDF2 (fallback), envelope encryption |
| AI | Python, scikit-learn (Isolation Forest), tiny stdlib HTTP service |
| CLI | Commander, Inquirer, Axios, Chalk, Ora |
| Tests | Jest, Supertest, in-memory fake database |

---

## 7. Getting started

### Prerequisites
Node.js 18+, Python 3.10+ (for the AI service), a free [Supabase](https://supabase.com) project. Mailjet and Google are **optional** for local use.

### 1 · Install
```bash
git clone https://github.com/maryamirshad04/envguardd.git
cd envguardd
(cd server && npm install)
(cd client && npm install)
(cd cli && npm install)
pip install -r envguard_ai/requirements.txt
```

### 2 · Database
In the Supabase **SQL Editor**, run [`SQLSchema.sql`](SQLSchema.sql) (everything, including the *ZERO-KNOWLEDGE / HARDENING* sections at the bottom).
Then **Project Settings → API Keys → legacy keys** and copy the `service_role` key.

### 3 · Configure
```bash
cp server/.env.example server/.env
cp client/.env.local.example client/.env.local
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"   # → JWT_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # → ENCRYPTION_KEY (master KEK)
```

Key variables in `server/.env`:

| Variable | Purpose |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Database access (legacy `service_role` key) |
| `JWT_SECRET`, `ENCRYPTION_KEY` | Session signing; master key that wraps per-environment data keys |
| `CLIENT_URL`, `ALLOWED_ORIGINS` | Frontend origin(s) for CORS and passkeys |
| `PASSKEY_RP_ID`, `PASSKEY_RP_NAME` | WebAuthn relying party (`localhost` in dev; your domain in prod) |
| `ANOMALY_SERVICE_URL` | e.g. `http://127.0.0.1:8001` (omit to disable AI scoring) |
| `SKIP_EMAIL_VERIFICATION=true` | **Dev only**: skip Mailjet email verification |
| `DEMO_MODE=true` | **Dev only**: enables `/api/demo/simulate-attack` |
| `MAILJET_*`, `GOOGLE_CLIENT_ID` | Optional: email + Google login |

### 4 · Run
```bash
# terminal 1: AI service
python -m envguard_ai.service.server              # :8001
# terminal 2: API
cd server && node server.js                       # :5055 (set PORT)
# terminal 3: website
cd client && npm run dev                          # :3000
```
Set `NEXT_PUBLIC_API_URL` in `client/.env.local` to the API URL.

No database yet? Try the self-contained demo (in-memory DB, login `demo@envguard.test` / `Demo1234!`):
```bash
cd server && npm run demo
```

---

## 8. Using the web app

1. **Sign up** → you land in a default *My Workspace* company as admin.
2. **Create a project** → environments (`development`, `staging`, `production`, …). `production` is **protected** automatically.
3. **Add variables** one by one, or import a `.env` file.
4. **Protected environment?** A *Confirm it's you* popup asks for passkey / authenticator code / password.
5. **Zero-knowledge environment** (tick the box when creating one): first time you set up the *vault* (passkey recommended; password fallback). From then on the browser encrypts and decrypts; the server only stores ciphertext. Only you (the owner) can open it.
6. **Rotate key** (panel under the environment tabs) re-encrypts everything with a brand-new key.
7. **Audit Logs → Verify log integrity** proves the history is untouched.
8. **Generate link** creates a one-time, browser-encrypted share link.

> **Passkeys & PRF:** PRF works with hardware security keys (e.g. YubiKey 5) and recent platform authenticators. Passkeys registered *before* PRF support was enabled may need re-registering. If your authenticator has no PRF, the vault falls back to a password and says so.

---

## 9. CLI reference

```bash
npm install -g envguard-secrets        # or: node cli/bin/envguard.js …
export ENVGUARD_API_URL=http://localhost:5055/api     # PowerShell: $env:ENVGUARD_API_URL="…"
```

| Area | Command | Description |
|---|---|---|
| Auth | `envguard login` · `logout` · `whoami` | Browser-approved login |
| | **`envguard stepup`** | Re-authenticate (TOTP/password), valid 5 min |
| Company | `company list` · `select <slug>` · `current` | |
| Project | `project list` · `select <slug>` · `current` | |
| Environment | `environment list` · `select <name>` · `current` | |
| | **`environment protect <name>`** / **`unprotect <name>`** | Require / drop step-up |
| | **`environment rotate-key [name]`** | Rotate the data key |
| Variables | `variable list` · `get` · `set <k> <v> [--secret] [--env]` · `delete` | |
| | `variable reveal` · `copy` · `copy-all` · `export [--file]` · `import <file>` | `import` flags: `--env --create --secret --secret-keys --skip-existing --dry-run` |
| **Audit** | **`envguard audit verify`** | Recompute the hash chain locally, detect tampering |

Protected environments make the CLI prompt for step-up automatically. Zero-knowledge environments are decrypted in the **browser** only; the CLI sees ciphertext for those.

---

## 10. Testing

```bash
cd server && npx jest                 # 200 tests: crypto, audit chain, step-up, ZK, routes, e2e threats
cd client && npx jest __tests__/lib   # browser crypto (vault, PRF simulation, tamper, AAD binding)
python -m envguard_ai.demo_scenarios  # AI model on normal vs attack behaviour
```

The `integration/` suites boot the **real Express app** against an in-memory database and replay each attack from [§4](#4-threat-model-attack--defence--proof). Manual checks:

| Do this | You should see |
|---|---|
| Open *production* | “Confirm it's you” popup |
| *Rotate key* | key `v1 → v2`, values unchanged |
| *Verify log integrity* | “Chain intact: N entries” |
| Open a share link twice | second time: “already viewed” |
| Edit a row in `audit_logs` (needs trigger disabled) → verify | “Tampering detected at entry N” |
| `POST /api/demo/simulate-attack`, reload | step-up popup even on *development* |
| 22 wrong logins | `429 Too many attempts` |

---

## 11. Project structure

```
envguardd/
├── client/            Next.js app (UI, Web Crypto vault in src/lib/vault.js, step-up + vault dialogs)
├── server/            Express API
│   └── src/
│       ├── routes/    auth · companies · share · audit · vault · stepup · demo
│       ├── utils/     envelope.js · auditChain.js · audit.js · stepUp.js · anomaly.js
│       └── middleware/ auth · companyAccess · security
├── cli/               envguard command line tool (+ independent audit verifier)
├── envguard_ai/       Isolation Forest model, inference, HTTP service, demo scenarios
├── docs/              Architecture diagrams, project report
└── SQLSchema.sql      Full database schema + migrations
```

---

## 12. Honest limitations

This is a **prototype security product**, not a replacement for a production secrets service.

- **Zero-knowledge is per environment and single-owner.** Only the creating user can decrypt a zero-knowledge environment; sharing with teammates uses browser-encrypted one-time links. Public-key sharing of vault keys to multiple members is future work.
- **Normal environments are server-side envelope encryption.** The server holds the master key (`ENCRYPTION_KEY`) and can decrypt those; use zero-knowledge for the most sensitive secrets.
- **Zero-knowledge environments can't be compared, synced or exported by the server** (it can't read them), and the CLI can't decrypt them.
- **PRF needs a capable authenticator**; otherwise the (weaker) password fallback applies and a forgotten vault password is unrecoverable by design.
- **The AI model is trained on synthetic data**, ~68 % precision; it triggers re-verification, not blocking.
- **Audit-chain tail truncation** by someone with database access is detected only against a head you saved earlier (the CLI saves it automatically).
- Out of scope: HSM integration, SSO, formal certification.

---

<div align="center">

Built as an information-security project · AES-256-GCM · WebAuthn PRF · Isolation Forest

</div>
