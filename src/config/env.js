// src/config/env.js
import dotenv from 'dotenv';

dotenv.config();

const isNeon = (process.env.DATABASE_URL || '').includes('neon.tech');
const authCookieSameSite = (
  process.env.AUTH_COOKIE_SAME_SITE ||
  (process.env.NODE_ENV === 'production' ? 'none' : 'lax')
).toLowerCase();

if (!['lax', 'strict', 'none'].includes(authCookieSameSite)) {
  throw new Error('AUTH_COOKIE_SAME_SITE debe ser lax, strict o none');
}

export default {
  environment: process.env.NODE_ENV || 'development',
  port: process.env.PORT || 4000,

  database: {
    connectionString: process.env.DATABASE_URL || 'postgresql://localhost/idon_control',
    ssl: isNeon ? { rejectUnauthorized: false } : false,
  },

  jwt: {
    secret: process.env.JWT_SECRET || 'your-secret-key-change-in-production',
    expiresIn: process.env.JWT_EXPIRATION || '24h',
  },

  corsOrigin: (process.env.CORS_ORIGIN || 'http://localhost:3000')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean),

  authCookie: {
    sameSite: authCookieSameSite,
    secure: process.env.NODE_ENV === 'production' || authCookieSameSite === 'none',
    domain: process.env.AUTH_COOKIE_DOMAIN?.trim() || undefined,
  },
};

if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  console.error('❌ FATAL: JWT_SECRET no configurado en producción');
  process.exit(1);
}