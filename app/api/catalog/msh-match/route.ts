import { NextRequest, NextResponse } from 'next/server';
import { matchUnlinkedLines, mshLinkStatus } from '@/lib/mshMatch';
import { jsonError } from '@/lib/errors';
import { rateLimit, clientKey, rateLimitHeaders } from '@/lib/rateLimit';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Catalog link status and a bounded backfill for program lines.
 *
 * GET  - aggregate counts only (no patient, employee or organization data).
 * POST - matches up to 20 distinct medicine names against the MedS Hub catalog.
 *        Idempotent, writes only catalog ids onto existing lines, and is rate
 *        limited because it is reachable without a session: the scheduled cron is
 *        the normal path, this exists so a run can be nudged without waiting a day.
 */

const RUN_BATCH = 20;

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
    const outcome = await matchUnlinkedLines({ limit: RUN_BATCH });
    return NextResponse.json({ ok: true, ...outcome, status: await mshLinkStatus() });
  } catch (e: unknown) {
    const { body, status } = jsonError(e);
    return NextResponse.json(body, { status });
  }
}
