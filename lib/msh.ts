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
  return params;
}

/**
 * Search the catalog. Returns `ok: true` when the API answered, even with no
 * matches, so callers can tell "nothing found" apart from "catalog unreachable".
 */
export async function mshSearchMedicines(
  q: string,
  limit = 8
): Promise<{ ok: boolean; items: MshMedicine[]; error?: string }> {
  const query = (q || '').trim();
  if (!query) return { ok: true, items: [] };
  const cap = Math.min(Math.max(Math.trunc(limit) || 8, 1), MAX_LIMIT);

  try {
    // An 8-32 digit query is a barcode: the one exact identifier the catalog has.
    if (/^\d{8,32}$/.test(query)) {
      const params = new URLSearchParams();
      params.set('limit', String(cap));
      params.append(
        'queries[]',
        JSON.stringify({ method: 'equal', attribute: 'barcode', values: [query] })
      );
      const exact = await fetchDocuments(params);
      if (exact.items.length) return { ok: true, items: exact.items };
    }

    const [en, ar] = await Promise.all([
      fetchDocuments(searchParams('name_en', query, cap)),
      fetchDocuments(searchParams('name_ar', query, cap)),
    ]);

    const seen = new Set<string>();
    const items: MshMedicine[] = [];
    for (const item of [...en.items, ...ar.items]) {
      const key = item.id || `${item.name_en ?? ''}|${item.name_ar ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
      if (items.length >= cap) break;
    }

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
