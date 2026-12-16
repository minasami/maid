/**
 * Links Medical Aid program lines to the MedS Hub catalog by id.
 *
 * Until now a line carried a free-text name and `chronic_med_lines.meddb_id` was
 * never written, so formulary rules, prices and stock could only ever be compared
 * by string. This module fills the id from the catalog and records how confident
 * the match was, so the rest of the platform can join on ids.
 *
 * Design rules:
 *  - Idempotent: safe to call on every cron run.
 *  - Conservative: an id is written only when the name match is strong. A weak
 *    match is recorded with its confidence and retried later, never guessed.
 *  - Bounded: a call handles at most `limit` distinct names so a cron stays fast.
 */

import { query } from '@/lib/db';
import { mshSearchMedicines, type MshMedicine } from '@/lib/msh';

/** Below this the line keeps a null meddb_id and is retried after the review window. */
export const MATCH_THRESHOLD = 0.75;
const DEFAULT_BATCH = 20;
const MAX_BATCH = 50;
const RETRY_AFTER = '7 days';
let ensuredInThisProcess = false;

export type MatchOutcome = {
  attempted: number;
  linked: number;
  low_confidence: number;
  failed: number;
  samples: { name: string; meddb_id: string | null; confidence: number; catalog_name: string | null }[];
};

function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Form words carry no identity: the catalog writes "F.C. TABS." where a request says "tablets". */
const FORM_WORDS = new Set([
  'tab', 'tabs', 'tablet', 'tablets', 'cap', 'caps', 'capsule', 'capsules',
  'f', 'c', 'fc', 'film', 'coated', 'sugar', 'sr', 'er', 'xr', 'mr', 'cr',
  'susp', 'suspension', 'syrup', 'soln', 'solution', 'vial', 'vials', 'amp', 'amps',
  'ampoule', 'ampoules', 'inj', 'injection', 'cream', 'ointment', 'gel', 'drops',
  'drop', 'spray', 'sachet', 'sachets', 'pack', 'box', 'bottle', 'oral', 'iv', 'im',
]);

function tokens(s: string): string[] {
  // Numbers are read before punctuation is stripped, so "12.5" stays one token and a
  // single-digit strength ("ELIQUIS 5 MG") is not dropped for being one character.
  const out: string[] = [];
  for (const m of s.toLowerCase().matchAll(/(\d+(?:\.\d+)?)|(\p{L}+)/gu)) {
    if (m[1]) {
      out.push(m[1]);
      continue;
    }
    const word = m[2];
    if (word.length >= 2 && !FORM_WORDS.has(word)) out.push(word);
  }
  return out;
}

function digitsOf(s: string): string[] {
  return s.match(/\d+(?:\.\d+)?/g) || [];
}

/**
 * 0..1: how much of the requested name the catalog name actually carries.
 * Every word of the request must appear in the candidate, and every number in the
 * request must appear as a number: "Insulin glargine" must not link to "INSULIN H BIO
 * NPH", and "Glucophage 850mg" must not link to the 1000 mg pack. A weak match scores
 * at most 0.5, below the linking threshold, so it goes to review instead of onto a
 * paid refill.
 */
export function matchScore(query: string, candidate: string): number {
  const q = tokens(query);
  const c = norm(candidate);
  if (!q.length || !c) return 0;
  if (c === norm(query)) return 1;

  // Numbers compare against the candidate's numbers, not its text: the normalized text
  // splits "12.5" into "12 5", so a substring test would reject a correct match.
  const present = new Set(digitsOf(candidate));
  let hits = 0;
  for (const token of q) {
    if (/^\d/.test(token)) {
      if (present.has(token)) hits++;
    } else if (c.includes(token)) {
      hits++;
    }
  }
  const partial = Math.min(0.5, hits / q.length);

  const wanted = q.filter((t) => /^\d/.test(t));
  if (wanted.length && wanted.some((n) => !present.has(n))) return partial;
  if (hits < q.length) return partial;

  const leads = c.startsWith(q[0]) ? 0.25 : 0;
  return Math.min(1, 1 + leads);
}

export function pickBest(
  query: string,
  items: MshMedicine[]
): { item: MshMedicine; confidence: number } | null {
  let best: { item: MshMedicine; confidence: number } | null = null;
  for (const item of items) {
    const name = item.name_en || item.name_ar || '';
    if (!name) continue;
    const confidence = matchScore(query, name);
    if (!best || confidence > best.confidence) best = { item, confidence };
  }
  return best;
}

/**
 * Adds the link columns. Medical Aid's tables are owned by the app's own database
 * user, so this runs as an ordinary DDL from the app rather than a manual migration.
 */
export async function ensureMshLinkColumns(): Promise<void> {
  if (ensuredInThisProcess) return;
  await query(`ALTER TABLE chronic_med_lines ADD COLUMN IF NOT EXISTS msh_matched_at timestamptz`);
  await query(`ALTER TABLE chronic_med_lines ADD COLUMN IF NOT EXISTS msh_match_confidence numeric(4,3)`);
  await query(`ALTER TABLE chronic_med_lines ADD COLUMN IF NOT EXISTS msh_barcode text`);
  await query(`ALTER TABLE chronic_programs ADD COLUMN IF NOT EXISTS pharmacy_id text`);
  await query(`ALTER TABLE refill_cycles ADD COLUMN IF NOT EXISTS pharmacy_id text`);
  await query(`ALTER TABLE refill_cycles ADD COLUMN IF NOT EXISTS msh_order_id text`);
  await query(`ALTER TABLE refill_cycles ADD COLUMN IF NOT EXISTS msh_quote_id text`);
  await query(
    `CREATE INDEX IF NOT EXISTS chronic_med_lines_meddb_idx
       ON chronic_med_lines (meddb_id) WHERE meddb_id IS NOT NULL`
  );
  await query(
    `CREATE INDEX IF NOT EXISTS refill_cycles_msh_order_idx
       ON refill_cycles (msh_order_id) WHERE msh_order_id IS NOT NULL`
  );
  ensuredInThisProcess = true;
}

/**
 * Matches unlinked program lines against the catalog. One catalog search per distinct
 * name, then every line carrying that name is updated together.
 */
export async function matchUnlinkedLines(opts?: { limit?: number }): Promise<MatchOutcome> {
  await ensureMshLinkColumns();
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? DEFAULT_BATCH), 1), MAX_BATCH);

  const names = await query<{ name: string }>(
    `SELECT DISTINCT COALESCE(NULLIF(trim(matched_name), ''), requested_name) AS name
       FROM chronic_med_lines
      WHERE meddb_id IS NULL
        AND is_active
        AND length(trim(COALESCE(matched_name, requested_name))) > 2
        AND (msh_matched_at IS NULL OR msh_matched_at < now() - interval '${RETRY_AFTER}')
      ORDER BY 1
      LIMIT $1`,
    [limit]
  );

  const outcome: MatchOutcome = {
    attempted: 0,
    linked: 0,
    low_confidence: 0,
    failed: 0,
    samples: [],
  };

  for (const row of names.rows) {
    outcome.attempted += 1;
    const found = await mshSearchMedicines(row.name, 5);

    if (!found.ok) {
      outcome.failed += 1;
      continue;
    }

    const best = pickBest(row.name, found.items);
    if (!best || best.confidence < MATCH_THRESHOLD) {
      outcome.low_confidence += 1;
      // Record the attempt so the line is not retried on every run, but leave the id
      // empty: a weak guess is worse than no id, because everything downstream trusts it.
      await query(
        `UPDATE chronic_med_lines
            SET msh_matched_at = now(), msh_match_confidence = $2
          WHERE meddb_id IS NULL
            AND COALESCE(NULLIF(trim(matched_name), ''), requested_name) = $1`,
        [row.name, best ? Number(best.confidence.toFixed(3)) : 0]
      );
      if (outcome.samples.length < 5) {
        outcome.samples.push({
          name: row.name,
          meddb_id: null,
          confidence: best ? Number(best.confidence.toFixed(3)) : 0,
          catalog_name: best ? best.item.name_en || best.item.name_ar || null : null,
        });
      }
      continue;
    }

    const updated = await query(
      `UPDATE chronic_med_lines
          SET meddb_id = $2,
              msh_barcode = $3,
              msh_matched_at = now(),
              msh_match_confidence = $4,
              updated_at = now()
        WHERE meddb_id IS NULL
          AND COALESCE(NULLIF(trim(matched_name), ''), requested_name) = $1`,
      [row.name, best.item.id, best.item.barcode, Number(best.confidence.toFixed(3))]
    );
    outcome.linked += updated.rowCount ?? 0;
    if (outcome.samples.length < 5) {
      outcome.samples.push({
        name: row.name,
        meddb_id: best.item.id ?? null,
        confidence: Number(best.confidence.toFixed(3)),
        catalog_name: best.item.name_en || best.item.name_ar || null,
      });
    }
  }

  return outcome;
}

export type LinkStatus = {
  lines_total: number;
  lines_linked: number;
  lines_unlinked: number;
  lines_needs_review: number;
  distinct_catalog_ids: number;
  programs_total: number;
  programs_with_pharmacy: number;
  last_attempt_at: string | null;
};

/** Aggregate counts only - no patient, employee or organization data. */
export async function mshLinkStatus(): Promise<LinkStatus> {
  await ensureMshLinkColumns();
  const lines = await query<{
    total: string;
    linked: string;
    unlinked: string;
    needs_review: string;
    distinct_ids: string;
    last_attempt: string | null;
  }>(
    `SELECT count(*)::text AS total,
            count(*) FILTER (WHERE meddb_id IS NOT NULL)::text AS linked,
            count(*) FILTER (WHERE meddb_id IS NULL)::text AS unlinked,
            count(*) FILTER (WHERE meddb_id IS NULL AND msh_matched_at IS NOT NULL)::text AS needs_review,
            count(DISTINCT meddb_id)::text AS distinct_ids,
            max(msh_matched_at)::text AS last_attempt
       FROM chronic_med_lines`
  );
  const programs = await query<{ total: string; with_pharmacy: string }>(
    `SELECT count(*)::text AS total,
            count(*) FILTER (WHERE pharmacy_id IS NOT NULL)::text AS with_pharmacy
       FROM chronic_programs`
  );
  const l = lines.rows[0];
  const p = programs.rows[0];
  return {
    lines_total: Number(l?.total ?? 0),
    lines_linked: Number(l?.linked ?? 0),
    lines_unlinked: Number(l?.unlinked ?? 0),
    lines_needs_review: Number(l?.needs_review ?? 0),
    distinct_catalog_ids: Number(l?.distinct_ids ?? 0),
    programs_total: Number(p?.total ?? 0),
    programs_with_pharmacy: Number(p?.with_pharmacy ?? 0),
    last_attempt_at: l?.last_attempt ?? null,
  };
}
