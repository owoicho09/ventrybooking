import type { SupabaseClient } from '@supabase/supabase-js';
import { getServerSupabase } from '@/lib/supabase/server';
import {
  discountAppliesToTier, discountPerTicket, normalizeDiscountCode, discountCodeProblem,
  type DiscountRule, type DiscountKind,
} from '@/lib/discount';

/**
 * Discount codes (065), server side: the one place that decides whether a
 * code works and what each ticket costs with it. The checkout preview
 * endpoint and paid checkout both go through here.
 */

export interface DiscountCodeRow {
  id: string;
  code: string;
  kind: DiscountKind;
  value: number;
  tier_ids: string[] | null;
  max_uses: number | null;
  used_count: number;
  expires_at: string | null;
  active: boolean;
}

export const DISCOUNT_SELECT = 'id, code, kind, value, tier_ids, max_uses, used_count, expires_at, active';

/** The shape the organiser's dashboard gets. */
export const discountPublicRow = (r: DiscountCodeRow & { created_at: string }) => ({
  id: r.id, code: r.code, kind: r.kind, value: Number(r.value), tierIds: r.tier_ids,
  maxUses: r.max_uses, used: r.used_count, expiresAt: r.expires_at, active: r.active, createdAt: r.created_at,
});

/** True when the event belongs to this organiser. */
export async function ownedEvent(organizerId: string, eventId: string): Promise<boolean> {
  const { data } = await getServerSupabase().from('events').select('id').eq('id', eventId).eq('organizer_id', organizerId).maybeSingle();
  return !!data;
}

export const ruleOf = (r: Pick<DiscountCodeRow, 'kind' | 'value' | 'tier_ids'>): DiscountRule => ({
  kind: r.kind, value: Number(r.value), tierIds: r.tier_ids && r.tier_ids.length ? r.tier_ids : null,
});

export const usesLeft = (r: Pick<DiscountCodeRow, 'max_uses' | 'used_count'>): number | null =>
  r.max_uses == null ? null : Math.max(0, r.max_uses - r.used_count);

// ── Brute-force limiting ────────────────────────────────────────────────
// Same table and window as the 054 tier codes, under its own key, so wrong
// discount guesses never lock a buyer out of a promo-code tier or vice versa.
const IP_LIMIT = 10, IP_WINDOW_MIN = 15;
const attemptKey = (ip: string, eventId: string) => `discount:ip:${ip}:event:${eventId}`;

async function attemptsBlocked(db: SupabaseClient, ip: string, eventId: string): Promise<boolean> {
  const { count } = await db
    .from('tier_code_attempts')
    .select('id', { count: 'exact', head: true })
    .eq('key', attemptKey(ip, eventId))
    .gte('created_at', new Date(Date.now() - IP_WINDOW_MIN * 60_000).toISOString());
  return (count ?? 0) >= IP_LIMIT;
}

async function recordFailedAttempt(db: SupabaseClient, ip: string, eventId: string) {
  const { error } = await db.from('tier_code_attempts').insert({ key: attemptKey(ip, eventId) });
  if (error) console.error('discountCodes: failed to record attempt', error.message);
}

export type DiscountCheck =
  | { ok: true; row: DiscountCodeRow }
  | { ok: false; status: number; error: string };

/**
 * Looks up a buyer-typed code for an event. A code that doesn't exist or is
 * switched off gets the same answer (so codes can't be probed) and counts
 * towards the wrong-guess limit; an expired or used-up real code says so.
 */
export async function checkDiscountCode(
  db: SupabaseClient,
  args: { eventId: string; rawCode: unknown; ip: string },
): Promise<DiscountCheck> {
  const code = normalizeDiscountCode(args.rawCode);
  if (!code) return { ok: false, status: 400, error: 'Enter a discount code.' };
  if (await attemptsBlocked(db, args.ip, args.eventId)) {
    return { ok: false, status: 429, error: 'Too many wrong codes. Wait 15 minutes and try again.' };
  }
  const { data } = discountCodeProblem(code)
    ? { data: null }
    : await db.from('discount_codes').select(DISCOUNT_SELECT).eq('event_id', args.eventId).eq('code', code).maybeSingle();
  const row = data as DiscountCodeRow | null;
  if (!row || !row.active) {
    await recordFailedAttempt(db, args.ip, args.eventId);
    return { ok: false, status: 404, error: 'That discount code doesn’t work for this event.' };
  }
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    return { ok: false, status: 410, error: 'That discount code has expired.' };
  }
  if (usesLeft(row) === 0) {
    return { ok: false, status: 410, error: 'That discount code has been fully used.' };
  }
  return { ok: true, row };
}

/**
 * Tiers that at least one working code (on, not expired, uses left) would
 * actually take money off. Lets the event page say "discount available"
 * without ever sending a code to the browser.
 */
export async function discountedTierIds(
  db: SupabaseClient,
  eventId: string,
  tiers: { id: string; price: number }[],
): Promise<Set<string>> {
  const out = new Set<string>();
  const { data, error } = await db.from('discount_codes').select(DISCOUNT_SELECT).eq('event_id', eventId).eq('active', true);
  if (error) { console.error('discountedTierIds error', error.message); return out; }
  const now = Date.now();
  for (const row of (data ?? []) as DiscountCodeRow[]) {
    if (row.expires_at && new Date(row.expires_at).getTime() <= now) continue;
    if (usesLeft(row) === 0) continue;
    const rule = ruleOf(row);
    for (const t of tiers) {
      if (discountAppliesToTier(rule, t.id) && discountPerTicket(Number(t.price), rule) > 0) out.add(t.id);
    }
  }
  return out;
}

export interface PricedLine {
  tierId: string;
  quantity: number;
  /** Price actually charged per ticket (before Ventry's fee). */
  unitPrice: number;
  /** Naira taken off each ticket; 0 when the code doesn't cover this tier. */
  discount: number;
}

export type CartPricing =
  | { ok: true; lines: PricedLine[]; discountedTickets: number; totalDiscount: number }
  | { ok: false; status: number; error: string };

/**
 * Prices a cart with a code. The code must take something off at least one
 * ticket, and can't be used on more tickets than it has uses left.
 */
export function priceCartWithDiscount(
  items: { tierId: string; quantity: number }[],
  tierById: Map<string, { name: string; price: number }>,
  row: DiscountCodeRow,
): CartPricing {
  const rule = ruleOf(row);
  const lines: PricedLine[] = items.map(i => {
    const price = Number(tierById.get(i.tierId)!.price);
    const discount = discountAppliesToTier(rule, i.tierId) ? discountPerTicket(price, rule) : 0;
    return { tierId: i.tierId, quantity: i.quantity, unitPrice: price - discount, discount };
  });
  const discountedTickets = lines.reduce((s, l) => s + (l.discount > 0 ? l.quantity : 0), 0);
  if (discountedTickets === 0) {
    return { ok: false, status: 400, error: 'That discount code doesn’t apply to the tickets you picked.' };
  }
  const left = usesLeft(row);
  if (left != null && discountedTickets > left) {
    return { ok: false, status: 400, error: `That discount code only has ${left} use${left === 1 ? '' : 's'} left. Lower the number of tickets.` };
  }
  return { ok: true, lines, discountedTickets, totalDiscount: lines.reduce((s, l) => s + l.discount * l.quantity, 0) };
}
