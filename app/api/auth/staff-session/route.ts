import { NextRequest, NextResponse } from 'next/server';
import { STAFF_COOKIE, staffAccessStatus } from '@/lib/staffAccess';
import { clearCookieOptions } from '@/lib/cookies';
import { resolveStaffRole } from '@/lib/staffRoles';
import { listMembershipsForEmail } from '@/lib/organizations';
import { resolveOrgScope } from '@/lib/orgScope';

export const dynamic = 'force-dynamic';

/**
 * GET — current staff session status
 * DELETE — clear staff cookie
 *
 * There is no POST any more: the MedS Hub Cognito callback
 * (/api/auth/cognito/callback) mints maa_ops_staff after it has checked the same
 * allowlist, staff role and org membership. Neon Auth is gone.
 */
export async function GET(req: NextRequest) {
  const status = staffAccessStatus(req);
  let roleInfo = null;
  if (status.staff_email) {
    try {
      roleInfo = await resolveStaffRole(status.staff_email);
    } catch {
      roleInfo = null;
    }
  }

  let memberships: unknown[] = [];
  let org_scope: unknown = null;
  if (status.staff_email) {
    try {
      memberships = await listMembershipsForEmail(status.staff_email);
    } catch {
      memberships = [];
    }
  }
  try {
    org_scope = await resolveOrgScope(req);
  } catch {
    org_scope = null;
  }

  return NextResponse.json({
    ok: true,
    ...status,
    role: roleInfo?.role ?? null,
    role_source: roleInfo?.source ?? null,
    can_manage_roles: roleInfo?.can_manage_roles ?? false,
    can_ops: roleInfo?.can_ops ?? status.staff_ok,
    org_memberships: memberships,
    org_scope,
  });
}

export async function DELETE() {
  const res = NextResponse.json({ ok: true, cleared: true });
  res.cookies.set(STAFF_COOKIE, '', clearCookieOptions());
  return res;
}
