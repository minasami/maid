import type { NextRequest } from 'next/server';

/** Cookie holding the Cognito OAuth state, PKCE verifier and post-login path. */
export const COGNITO_STATE_COOKIE = 'maa_cog_state';

/** MedS Hub's Cognito hosted UI and web client. Both are public values; env overrides win. */
const DEFAULT_COGNITO_DOMAIN = 'https://auth.medshub.tech';
const DEFAULT_COGNITO_CLIENT_ID = '7ut48afutvqug5tb0lckknkkdr';

export function cognitoConfig() {
  const domain = (process.env.COGNITO_DOMAIN || DEFAULT_COGNITO_DOMAIN).replace(/\/+$/, '');
  const clientId = process.env.COGNITO_CLIENT_ID || DEFAULT_COGNITO_CLIENT_ID;
  return { domain, clientId, configured: Boolean(domain && clientId) };
}

/** Must match the callback URL registered on the MedS Hub Cognito app client. */
export function callbackUrl(req: NextRequest): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL || req.nextUrl.origin).replace(/\/+$/, '');
  return `${base}/api/auth/cognito/callback`;
}
