import type { NextRequest } from 'next/server';

/** Cookie holding the Cognito OAuth state, PKCE verifier and post-login path. */
export const COGNITO_STATE_COOKIE = 'maa_cog_state';

export function cognitoConfig() {
  const domain = (process.env.COGNITO_DOMAIN || '').replace(/\/+$/, '');
  const clientId = process.env.COGNITO_CLIENT_ID || '';
  return { domain, clientId, configured: Boolean(domain && clientId) };
}

/** Must match the callback URL registered on the MedS Hub Cognito app client. */
export function callbackUrl(req: NextRequest): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL || req.nextUrl.origin).replace(/\/+$/, '');
  return `${base}/api/auth/cognito/callback`;
}
