/**
 * Medicine Support Hub (MSH) catalog client for the ops platform.
 *
 * Reads the public catalog API: an Appwrite-compatible document list served by the
 * AWS phase-1 catalog Lambda. That is the only surface that returns JSON for the
 * catalog. The marketing site (medicinesupport.app) answers these paths with its own
 * HTML page and status 200, which is why the previous version of this client silently
 * returned "unreachable" on every call.
 *
 * Env (optional):
 *   MSH_API_BASE     default https://t8s0eaytq4.execute-api.us-east-1.amazonaws.com
 *   MSH_CATALOG_DB   default medicine_support_hub
 *   MSH_API_KEY      bearer token, only if a partner route ever requires one
 */

export type MshMedicine = {
  /** medicines.$id — the catalog join key (e.g. med_4125048216007969). */
  id?: string;
  canonical_id?: string | number | null;
  barcode?: string | null;
  name_en?: string | null;
  name_ar?: string | null;
  scientific_name?: string | null;
  manufacturer?: string | null;
  strength?: string | null;
  category?: string | null;
  /** The catalog carries no public price; kept for shape compatibility. */
  price_egp?: number | null;
  raw?: unknown;
};

type MshDoc = Record<string, unknown>;

const DEFAULT_BASE = 'https://t8s0eaytq4.execute-api.us-east-1.amazonaws.com';
const DEFAULT_DB = 'medicine_support_hub';
const TIMEOUT_MS = 12_000;
const MAX_LIMIT = 25;

export function mshConfigured(): boolean {
  return true;
}

function baseUrl(): string {
  return (process.env.MSH_API_BASE || DEFAULT_BASE).replace(/\/+$/, '');
}

function databaseId(): string {
  return process.env.MSH_CATALOG_DB || DEFAULT_DB;
}

function documentsUrl(params: URLSearchParams): string {
  return `${baseUrl()}/v1/databases/${encodeURIComponent(
    databaseId()
  )}/collections/medicines/documents?${params.toString()}`;
}

function mshFetch(url: string): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (process.env.MSH_API_KEY) {
    headers.Authorization = `Bearer ${process.env.MSH_API_KEY}`;
  }
  return fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

function toMedicine(d: MshDoc): MshMedicine {
  const str = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v : null;
  return {
    id: str(d.$id) || str(d.id) || undefined,
    canonical_id: (d.canonical_id as string | number | null) ?? null,
    barcode: str(d.barcode),
    name_en: str(d.name_en),
    name_ar: str(d.name_ar),
    scientific_name: str(d.scientific_name),
    manufacturer: str(d.manufacturer) || str(d.toll_manufacturer),
    strength: str(d.strength),
    category: str(d.category),
    price_egp: null,
    raw: d,
  };
}

async function fetchDocuments(
  params: URLSearchParams
): Promise<{ items: MshMedicine[]; error?: string }> {
  const res = await mshFetch(documentsUrl(params));
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 200);
    } catch {
      /* body is not readable; the status is enough */
    }
    return { items: [], error: `catalog ${res.status}${detail ? ` ${detail}` : ''}` };
  }
  const data = (await res.json()) as { total?: number; documents?: MshDoc[] };
  const docs = Array.isArray(data?.documents) ? data.documents : [];
  return {
    items: docs.filter((d) => d.is_hidden !== true).map(toMedicine),
  };
}

function searchParams(attribute: string, value: string, limit: number): URLSearchParams {
  const params = new URLSearchParams();
  params.set('limit', String(limit));
  params.append(
    'queries[]',
    JSON.stringify({ method: 'search', attribute, values: [value] })
  );
  // The catalog's search_score is a record-quality score, not a relevance score, but
  // ordering by it beats insertion order and keeps results stable between calls.
  params.append(
    'queries[]',
    JSON.stringify({ method: 'orderDesc', attribute: 'search_score' })
  );
  return params;
}

function tokensOf(query: string): string[] {
  return query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

/**
 * The catalog's fulltext search ORs the words and prefix-matches only the last one, so
 * a whole-phrase query matches far too much ("xarelto 15 mg 42" also matches
 * "CYSTINOL 425 MG"). Rank the candidates by how much of the query the name actually
 * carries, with a bonus when the name leads with the first word.
 */
function rank(items: MshMedicine[], query: string): MshMedicine[] {
  const tokens = tokensOf(query);
  if (tokens.length < 2) return items;
  const scored = items.map((item) => {
    const name = `${item.name_en ?? ''} ${item.name_ar ?? ''}`.toLowerCase();
    let hits = 0;
    for (const token of tokens) if (name.includes(token)) hits++;
    const leads = name.trimStart().startsWith(tokens[0]) ? 0.5 : 0;
    return { item, score: hits / tokens.length + leads };
  });
  return scored
    .filter((s) => s.score >= 0.5)
    .sort((a, b) => b.score - a.score)
    .map((s) => s.item);
}

/**
 * Search the catalog. Returns `ok: true` when the API answered, even with no
 * matches, so callers can tell "nothing found" apart from "catalog unreachable".
 *
 * Only the leading word goes to the API: a whole-phrase search over 85k documents
 * ranks by quality score and can bury the exact product ("concor 5" returned
 * "CIS-ATRACURE 5ML" and no CONCOR at all), and a prefix scan takes 3.5s. Searching
 * the leading word uses the fulltext index, then the remaining words rank the
 * candidates here.
 */
export async function mshSearchMedicines(
  q: string,
  limit = 8
): Promise<{ ok: boolean; items: MshMedicine[]; error?: string }> {
  const query = (q || '').trim();
  if (!query) return { ok: true, items: [] };
  const cap = Math.min(Math.max(Math.trunc(limit) || 8, 1), MAX_LIMIT);
  const fetchSize = Math.min(Math.max(cap * 3, cap), MAX_LIMIT);

  try {
    const tokens = tokensOf(query);
    const primary = tokens[0] ?? query;

    const [en, ar] = await Promise.all([
      fetchDocuments(searchParams('name_en', primary, fetchSize)),
      fetchDocuments(searchParams('name_ar', primary, fetchSize)),
    ]);

    const seen = new Set<string>();
    const merged: MshMedicine[] = [];
    for (const item of [...en.items, ...ar.items]) {
      const key = item.id || `${item.name_en ?? ''}|${item.name_ar ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }

    const ranked = rank(merged, query);
    const items = (ranked.length ? ranked : merged).slice(0, cap);
    const error = en.error && ar.error ? en.error : undefined;
    return { ok: !error, items, error };
  } catch (e: unknown) {
    return {
      ok: false,
      items: [],
      error:
        e instanceof Error
          ? `MedS Hub catalog unreachable: ${e.message}`
          : 'MedS Hub catalog unreachable',
    };
  }
}

/**
 * Fetch one catalog document by id. `ok: true` with no item means the id is not in
 * the catalog (the caller decides what that means); `ok: false` means the API failed
 * and nothing should be concluded from it.
 */
export async function mshGetMedicine(
  id: string
): Promise<{ ok: boolean; item?: MshMedicine; error?: string }> {
  const clean = (id || '').trim();
  if (!clean) return { ok: false, error: 'missing id' };
  try {
    const res = await mshFetch(
      `${baseUrl()}/v1/databases/${encodeURIComponent(
        databaseId()
      )}/collections/medicines/documents/${encodeURIComponent(clean)}`
    );
    if (res.status === 404) return { ok: true };
    if (!res.ok) return { ok: false, error: `catalog ${res.status}` };
    const doc = (await res.json()) as MshDoc;
    return { ok: true, item: toMedicine(doc) };
  } catch (e: unknown) {
    return {
      ok: false,
      error: e instanceof Error ? `catalog unreachable: ${e.message}` : 'catalog unreachable',
    };
  }
}

/**
 * Cost estimate. The public catalog carries no prices, so this reports the
 * matched catalog ids and leaves the money to the Egyptian drug database
 * (which intake uses first) or, for a payer, to a pharmacy quote.
 */
export async function mshEstimateCost(
  lines: { query: string; quantity?: number; canonical_id?: string | number }[]
): Promise<{
  ok: boolean;
  total_egp?: number | null;
  lines?: unknown[];
  disclaimer?: string;
  error?: string;
}> {
  const out: unknown[] = [];
  for (const line of lines) {
    const { items } = await mshSearchMedicines(line.query, 1);
    const hit = items[0];
    const qty = line.quantity && line.quantity > 0 ? line.quantity : 1;
    out.push({
      query: line.query,
      matched: hit?.name_en || hit?.name_ar || null,
      medicine_id: hit?.id ?? null,
      unit_price_egp: null,
      quantity: qty,
      line_total: null,
    });
  }
  return {
    ok: false,
    total_egp: null,
    lines: out,
    disclaimer:
      'The MedS Hub catalog has no public price for these items. Use the Egyptian drug database estimate, or a pharmacy quote for an aid refill.',
  };
}
