import { NextRequest, NextResponse } from 'next/server';
import { clearCookieOptions, sessionCookieOptions } from '@/lib/cookies';
import { listMembershipsForEmail } from '@/lib/organizations';
import { isEmailAllowed, signStaffToken, STAFF_COOKIE } from '@/lib/staffAccess';
import { resolveStaffRole } from '@/lib/staffRoles';
import { callbackUrl, cognitoConfig, COGNITO_STATE_COOKIE } from '@/lib/cognitoStaffAuth';

export const dynamic = 'force-dynamic';

function fail(req: NextRequest, reason: string) {
  const res = NextResponse.redirect(
    new URL(`/sign-in?error=${encodeURIComponent(reason)}`, req.nextUrl.origin)
  );
  res.cookies.set(COGNITO_STATE_COOKIE, '', clearCookieOptions());
  return res;
}

/**
 * GET — Cognito hosted-UI return: exchange the code, read the identity, then mint the
 * same signed staff cookie the Neon Auth path minted. Allowlist, DB role and org
 * membership are checked exactly as before, so the gate is unchanged.
 */
export async function GET(req: NextRequest) {
  const { domain, clientId, configured } = cognitoConfig();
  if (!configured) return fail(req, 'cognito_not_configured');

  const code = req.nextUrl.searchParams.get('code');
  const state = req.nextUrl.searchParams.get('state');
  if (req.nextUrl.searchParams.get('error')) {
    return fail(req, req.nextUrl.searchParams.get('error') || 'cancelled');
  }
  if (!code || !state) return fail(req, 'missing_code');

  const stored = req.cookies.get(COGNITO_STATE_COOKIE)?.value || '';
  const [storedState, verifier, encodedNext] = stored.split(':');
  if (!storedState || storedState !== state || !verifier) return fail(req, 'state_mismatch');
  const nextRaw = decodeURIComponent(encodedNext || '/admin');
  const next = nextRaw.startsWith('/') && !nextRaw.startsWith('//') ? nextRaw : '/admin';

  let email = '';
  let name: string | null = null;
  try {
    const tokenRes = await fetch(`${domain}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: callbackUrl(req),
        code_verifier: verifier,
      }),
    });
    if (!tokenRes.ok) return fail(req, 'token_exchange_failed');
    const tokens = (await tokenRes.json()) as { access_token?: string };
    if (!tokens.access_token) return fail(req, 'no_access_token');

    const infoRes = await fetch(`${domain}/oauth2/userInfo`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    if (!infoRes.ok) return fail(req, 'userinfo_failed');
    const info = (await infoRes.json()) as {
      email?: string;
      name?: string;
      username?: string;
    };
    email = String(info.email || '').trim().toLowerCase();
    name = info.name || info.username || null;
  } catch {
    return fail(req, 'cognito_unreachable');
  }

  if (!email.includes('@')) return fail(req, 'no_email');

  const roleInfo = await resolveStaffRole(email).catch(() => null);
  const memberships = await listMembershipsForEmail(email).catch(() => []);
  const allowed =
    isEmailAllowed(email) ||
    Boolean(roleInfo?.can_ops) ||
    roleInfo?.source === 'env_admin' ||
    memberships.length > 0;

  if (!allowed) return fail(req, 'email_not_allowed');

  const res = NextResponse.redirect(new URL(next, req.nextUrl.origin));
  res.cookies.set(STAFF_COOKIE, signStaffToken(email), sessionCookieOptions(60 * 60 * 12));
  res.cookies.set(COGNITO_STATE_COOKIE, '', clearCookieOptions());
  void name;
  return res;
}
