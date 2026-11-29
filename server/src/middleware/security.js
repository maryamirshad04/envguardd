const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const off = process.env.NODE_ENV === 'test';
const limiter = (windowMs, max, message) =>
  rateLimit({ windowMs, max, standardHeaders: true, legacyHeaders: false, skip: () => off, message: { error: message } });

// Brute-force protection: password guessing, TOTP guessing, step-up guessing, share-link guessing.
const authLimiter = limiter(15 * 60 * 1000, 20, 'Too many attempts. Please wait 15 minutes and try again.');
const stepUpLimiter = limiter(15 * 60 * 1000, 10, 'Too many verification attempts. Please wait 15 minutes.');
const shareLimiter = limiter(15 * 60 * 1000, 60, 'Too many requests. Please slow down.');

function applySecurity(app) {
  app.disable('x-powered-by');
  app.use(helmet({ crossOriginResourcePolicy: false })); // API is called cross-origin by the website
  app.use('/api/auth/login', authLimiter);
  app.use('/api/auth/signup', authLimiter);
  app.use('/api/auth/forgot-password', authLimiter);
  app.use('/api/auth/step-up', stepUpLimiter);
  app.use('/api/share', shareLimiter);
}

module.exports = { applySecurity };
