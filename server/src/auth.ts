import { apiKey } from '@better-auth/api-key';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { openAPI } from 'better-auth/plugins';
import { db, schema } from './db/index.js';
import { profile } from './db/schema.js';
import { env, isProd, providers, trustedOrigins } from './env.js';
import { sendMail } from './lib/mail.js';
import { billing } from './lib/billing.js';
import { APIError } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import { billingCustomer } from './db/schema.js';
import { apikey } from './db/auth-schema.js';

export const AUTH_BASE_PATH = '/v1/auth';

/** Scope that lets us read the signed-in user's YouTube channel, requested only when they link YouTube. */
export const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';

export const auth = betterAuth({
  appName: 'Undertow',
  baseURL: env.PUBLIC_URL,
  basePath: AUTH_BASE_PATH,
  secret: env.AUTH_SECRET,
  trustedOrigins,
  database: drizzleAdapter(db, { provider: 'pg', schema }),

  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    minPasswordLength: 10,
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, url }) => {
      await sendMail(user.email, 'Reset your Undertow password', `Use this link to choose a new Undertow password:\n${url}\n\nIf you didn't ask for a reset, ignore this email and your password stays as it is.`);
    },
  },
  emailVerification: {
    sendOnSignUp: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      await sendMail(user.email, 'Confirm your Undertow email', `Open this link to confirm your address and finish setting up your Undertow account:\n${url}\n\nIf you didn't sign up, ignore this email.`);
    },
  },

  socialProviders: {
    ...(providers.google ? {
      google: {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
        // Offline access gives a refresh token, so YouTube can be read after the first hour.
        accessType: 'offline',
        prompt: 'select_account consent',
      },
    } : {}),
    ...(providers.discord ? {
      discord: { clientId: env.DISCORD_CLIENT_ID, clientSecret: env.DISCORD_CLIENT_SECRET },
    } : {}),
  },

  // People can delete their account; projects, templates, palettes and usage go with it (foreign keys cascade).
  // API keys have no foreign key to the user, so afterDelete removes them; the plugin doesn't check the owner still exists.
  user: { deleteUser: { enabled: true, afterDelete: async (u) => {
    await db.delete(apikey).where(eq(apikey.referenceId, u.id));
  }, beforeDelete: async (u) => {
    const row = await db.query.billingCustomer.findFirst({ where: eq(billingCustomer.userId, u.id) });
    if (!billing && !row?.customerId) return;
    if (!billing) throw new APIError('SERVICE_UNAVAILABLE', { message: 'Billing must be available before deleting this account.' });
    try { await billing.beforeDelete(u.id); }
    catch (error) { throw new APIError('CONFLICT', { message: error instanceof Error ? error.message : 'Could not check billing.' }); }
  } } },

  account: {
    // Linked accounts ("attach Discord") often use a different email than the sign-in one.
    // No provider is "trusted": that would let an unverified address at the provider sign in to the account that owns it.
    accountLinking: { enabled: true, allowDifferentEmails: true },
    encryptOAuthTokens: true,
  },

  databaseHooks: {
    user: {
      create: {
        after: async (u) => { await db.insert(profile).values({ userId: u.id }).onConflictDoNothing(); },
      },
    },
  },

  advanced: {
    cookiePrefix: 'ut',
    useSecureCookies: isProd,
    // Behind Cloudflare and Caddy, the socket address is the proxy's; rate limits need the visitor's.
    ipAddress: { ipAddressHeaders: ['cf-connecting-ip', 'x-forwarded-for'] },
  },

  // Keys are managed through /v1/keys, which enforces the plan's limit. The plugin's own routes don't.
  disabledPaths: ['/api-key/create', '/api-key/update', '/api-key/delete', '/api-key/list', '/api-key/get'],

  plugins: [
    // Keys are verified and rate limited by our own middleware (per plan), not the plugin's defaults.
    apiKey({ defaultPrefix: 'ut_', apiKeyHeaders: ['x-api-key'], rateLimit: { enabled: false }, enableMetadata: true, maximumNameLength: 80 }),
    openAPI({ disableDefaultReference: true }),
  ],
});

export type Session = typeof auth.$Infer.Session;
