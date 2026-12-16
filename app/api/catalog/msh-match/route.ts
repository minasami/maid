import { NextRequest, NextResponse } from 'next/server';
import { matchUnlinkedLines, mshLinkStatus, recheckLinkedLines } from '@/lib/mshMatch';
import { jsonError } from '@/lib/errors';
import { rateLimit, clientKey, rateLimitHeaders } from '@/lib/rateLimit';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Catalog link status and a bounded backfill for program lines.
 *
 * GET  - aggregate counts only (no patient, employee or organization data).
 * POST - matches up to 20 distinct medicine names against the MedS Hub catalog.
 * POST ?action=recheck - re-scores up to 25 already-linked catalog ids and clears the
 *        ones whose name no longer holds up, so a bad link cannot survive.
 *        Both are idempotent, write only catalog ids, and are rate limited because
 *        they are reachable without a session: the scheduled cron is the normal path,
 *        these exist so a run can be nudged without waiting a day.
 */

const RUN_BATCH = 20;
const RECHECK_BATCH = 25;

export async function GET() {
  try {
    if (!process.env.DATABASE_URL) {
      return NextResponse.json({ ok: false, error: 'DATABASE_URL not set' }, { status: 503 });
    }
    return NextResponse.json({ ok: true, status: await mshLinkStatus() });
  } catch (e: unknown) {
    const { body, status } = jsonError(e);
    return NextResponse.json(body, { status });
  }
}

export async function POST(req: NextRequest) {
  try {
    if (!process.env.DATABASE_URL) {
      return NextResponse.json({ ok: false, error: 'DATABASE_URL not set' }, { status: 503 });
    }
    const rl = rateLimit(`msh-match:${clientKey(req)}`, { limit: 6, windowMs: 60_000 });
    if (!rl.ok) {
      return NextResponse.json(
        { ok: false, error: 'Too many requests', code: 'rate_limited' },
        { status: 429, headers: rateLimitHeaders(rl) }
      );
    }
    const action = req.nextUrl.searchParams.get('action') || 'match';
    if (action === 'recheck') {
      const rechecked = await recheckLinkedLines({
        limit: RECHECK_BATCH,
        after: req.nextUrl.searchParams.get('after'),
      });
      return NextResponse.json({ ok: true, recheck: rechecked, status: await mshLinkStatus() });
    }
    if (action !== 'match') {
      return NextResponse.json({ ok: false, error: 'Unknown action' }, { status: 400 });
    }
    const outcome = await matchUnlinkedLines({ limit: RUN_BATCH });
    return NextResponse.json({ ok: true, ...outcome, status: await mshLinkStatus() });
  } catch (e: unknown) {
    const { body, status } = jsonError(e);
    return NextResponse.json(body, { status });
  }
}
