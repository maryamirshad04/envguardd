require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');

const authRoutes = require('./routes/auth');
const stepUpRoutes = require('./routes/stepup');
const companyRoutes = require('./routes/companies');
const inviteRoutes = require('./routes/invites');
const shareRoutes = require('./routes/share');
const cliRoutes = require('./routes/cli');
const logger = require('./utils/logger');
const auditRoutes = require('./routes/audit');

const { applySecurity } = require('./middleware/security');

// A bad request must never be able to take the whole server down.
process.on('unhandledRejection', (err) => logger.error({ error: String(err?.message || err) }, 'Unhandled rejection'));

const app = express();

const allowedOrigins = (process.env.ALLOWED_ORIGINS || process.env.CLIENT_URL || 'http://localhost:3000')
  .split(',')
  .map(origin => origin.trim());

logger.info({ allowedOrigins }, 'CORS allowed origins');

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);

      if (allowedOrigins.includes(origin)) {
        logger.debug({ origin }, 'CORS allowed');
        callback(null, true);
      } else {
        logger.warn({ origin, allowedOrigins }, 'CORS blocked');
        callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Step-Up-Token'],
  })
);

app.use(express.json({ limit: '1mb' }));
applySecurity(app);
app.use(cookieParser());

app.use('/api/auth/step-up', stepUpRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/auth/cli', cliRoutes);
app.use('/api/companies', companyRoutes);
app.use('/api/invites', inviteRoutes);
app.use('/api', shareRoutes);
app.use('/api/audit', auditRoutes);
app.use('/api/vault', require('./routes/vault'));

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.use((req, res, next) => {
  logger.info({ method: req.method, url: req.url, origin: req.headers.origin });
  next();
});

// Last-resort error handler: return 400/500 instead of crashing.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  logger.error({ error: err.message, path: req.path }, 'Request error');
  res.status(err.status || 500).json({ error: err.status && err.status < 500 ? err.message : 'Internal server error' });
});

module.exports = app;
