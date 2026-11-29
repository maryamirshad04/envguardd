// Dummy environment so route tests can load modules that read config at import time.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-role-key';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.MAILJET_API_KEY = process.env.MAILJET_API_KEY || 'test';
process.env.MAILJET_API_SECRET = process.env.MAILJET_API_SECRET || 'test';
process.env.MAILJET_SENDER_EMAIL = process.env.MAILJET_SENDER_EMAIL || 'noreply@example.com';
process.env.CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:3000';
process.env.SKIP_EMAIL_VERIFICATION = 'false';
process.env.DEMO_MODE = 'false';
