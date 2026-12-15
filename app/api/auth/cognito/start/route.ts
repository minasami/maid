import { createHash, randomBytes } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { cookieSecure } from '@/lib/cookies';
import { callbackUrl, cognitoConfig, COGNITO_STATE_COOKIE } from '@/lib/cognitoStaffAuth';

export const dynamic = 'force-dynamic';

/**
 * GET — begin staff sign-in on the MedS Hub Cognito hosted UI.
 * Replaces the Neon Auth (Google) start: same destination, MedS Hub's own identity.
 */
export async function GET(req: NextRequest) {
  const { domain, clientId, configured } = cognitoConfig();
  if (!configured) {
    return NextResponse.redirect(
      new URL('/sign-in?error=cognito_not_configured', req.nextUrl.origin)
    );
  }

  const nextParam = req.nextUrl.searchParams.get('next') || '/admin';
  const next = nextParam.startsWith('/') && !nextParam.startsWith('//') ? nextParam : '/admin';

  const state = randomBytes(16).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  const url = new URL(`${domain}/oauth2/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', callbackUrl(req));
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');

  const res = NextResponse.redirect(url.toString());
  res.cookies.set(COGNITO_STATE_COOKIE, `${state}:${verifier}:${encodeURIComponent(next)}`, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure(),
    path: '/',
    maxAge: 600,
  });
  return res;
}
