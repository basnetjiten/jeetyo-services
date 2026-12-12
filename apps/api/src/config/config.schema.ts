import * as Joi from 'joi';

export const configValidationSchema = Joi.object({
  PORT: Joi.number().default(3000),
  NODE_ENV: Joi.string().valid('development', 'production', 'test').default('development'),
  APP_ENV: Joi.string().valid('local', 'development', 'staging', 'production').default('local'),
  FRONTEND_URLS: Joi.string().optional().allow(''),
  SUPABASE_URL: Joi.string().uri().required(),
  SUPABASE_ANON_KEY: Joi.string().required(),
  SUPABASE_SERVICE_ROLE_KEY: Joi.string().required(),
  SUPABASE_KYC_BUCKET: Joi.string().default('kyc-documents'),
  JWT_ACCESS_TOKEN_SECRET: Joi.string().min(16).required(),
  JWT_ACCESS_TOKEN_EXPIRE_IN: Joi.string().default('15m'),
  JWT_REFRESH_TOKEN_SECRET: Joi.string().min(16).required(),
  JWT_REFRESH_TOKEN_EXPIRE_IN: Joi.string().default('30d'),
  JWT_BIOMETRIC_TOKEN_SECRET: Joi.string().optional().allow(''),
  JWT_BIOMETRIC_TOKEN_EXPIRE_IN: Joi.string().default('90d'),
  GOOGLE_CLIENT_ID: Joi.string().optional().allow(''),
  // KYC field encryption (base64, 32 bytes each). Required for KYC payout/document endpoints.
  KYC_ENCRYPTION_KEY: Joi.string().optional().allow(''),
  KYC_HASH_KEY: Joi.string().optional().allow(''),
  // SMS vendor for phone OTP. Only 'stub' is implemented (Sparrow / Aakash / Twilio TBD).
  SMS_PROVIDER: Joi.string().valid('stub', 'sparrow', 'aakash', 'twilio').default('stub'),
  // Push (FCM). Optional: push delivery is skipped when unset.
  FIREBASE_PROJECT_ID: Joi.string().optional().allow(''),
  FIREBASE_CLIENT_EMAIL: Joi.string().optional().allow(''),
  FIREBASE_PRIVATE_KEY: Joi.string().optional().allow(''),
  EMAIL_PROVIDER: Joi.string().valid('nodemailer', 'resend', 'postmark').default('nodemailer'),
  EMAIL_FROM_EMAIL: Joi.string().email().default('noreply@jeetyo.app'),
  EMAIL_FROM_NAME: Joi.string().max(120).default('Jeetyo'),
  SMTP_HOST: Joi.string().optional().allow(''),
  SMTP_PORT: Joi.number().default(587),
  SMTP_USER: Joi.string().optional().allow(''),
  SMTP_PASS: Joi.string().optional().allow(''),
  RESEND_API_KEY: Joi.string().optional().allow(''),
  POSTMARK_SERVER_TOKEN: Joi.string().optional().allow(''),
  USE_STATIC_OTP: Joi.string().valid('true', 'false').optional(),
  // Dev/staging only (ignored when NODE_ENV=production): credit a reward claim on the app's
  // confirm, because Google's sample ad units never send the SSV postback.
  REWARD_CLAIM_TRUST_CLIENT: Joi.string().valid('true', 'false').optional(),
  MIN_WITHDRAWAL_COINS: Joi.number().integer().min(100).default(5000),
  REQUIRE_KYC_FOR_WITHDRAWAL: Joi.boolean().truthy('true').falsy('false').default(true),
  SPIN_DAILY_LIMIT: Joi.number().integer().min(1).max(50).default(5),
});
