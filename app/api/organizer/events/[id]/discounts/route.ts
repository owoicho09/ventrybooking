import { NextRequest, NextResponse } from 'next/server';
import { getAuthUser } from '@/lib/server/auth';
import { getServerSupabase } from '@/lib/supabase/server';
import { DISCOUNT_SELECT, discountPublicRow as publicRow, ownedEvent, type DiscountCodeRow } from '@/lib/server/discountCodes';
import { MAX_PERCENT, discountCodeProblem, normalizeDiscountCode } from '@/lib/discount';

type Params = { params: Promise<{ id: string }> };
const MAX_CODES_PER_EVENT = 100;

/** Discount codes for one of this organiser's events (065). */
export async function GET(_req: NextRequest, { params }: Params) {
  const user = await getAuthUser();
  if (!user || user.role !== 'organizer') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;
  if (!(await ownedEvent(user.sub, id))) return NextResponse.json({ error: 'Event not found' }, { status: 404 });

  const { data, error } = await getServerSupabase()
    .from('discount_codes').select(`${DISCOUNT_SELECT}, created_at`)
    .eq('event_id', id).order('created_at', { ascending: false });
  if (error) return NextResponse.json({ error: 'Failed to load discount codes' }, { status: 500 });
  return NextResponse.json({ success: true, data: (data ?? []).map(r => publicRow(r as DiscountCodeRow & { created_at: string })) });
}

/**
 * Create a code: { code, kind: 'percent'|'amount', value, tierIds?: string[]|null,
 * maxUses?: number|null, expiresAt?: ISO string|null }.
 */
export async function POST(req: NextRequest, { params }: Params) {
  const user = await getAuthUser();
  if (!user || user.role !== 'organizer') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;
  if (!(await ownedEvent(user.sub, id))) return NextResponse.json({ error: 'Event not found' }, { status: 404 });
  const db = getServerSupabase();

  const body = await req.json().catch(() => ({})) as Record<string, unknown>;
  const code = normalizeDiscountCode(body.code);
  const problem = discountCodeProblem(code);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  const kind = body.kind === 'amount' ? 'amount' : body.kind === 'percent' ? 'percent' : null;
  if (!kind) return NextResponse.json({ error: 'Choose a percentage or a naira amount off' }, { status: 400 });
  const value = Math.round(Number(body.value));
  if (!Number.isFinite(value) || value <= 0) return NextResponse.json({ error: 'Enter how much the discount is' }, { status: 400 });
  if (kind === 'percent' && value > MAX_PERCENT) return NextResponse.json({ error: `A percentage discount can be at most ${MAX_PERCENT}%` }, { status: 400 });

  // Tiers: null/empty = every paid tier. Otherwise each must be a paid tier of this event.
  let tierIds: string[] | null = null;
  if (Array.isArray(body.tierIds) && body.tierIds.length) {
    const wanted = [...new Set(body.tierIds.filter((t): t is string => typeof t === 'string'))];
    const { data: tiers } = await db.from('ticket_tiers').select('id, price').eq('event_id', id).in('id', wanted);
    const paid = (tiers ?? []).filter(t => Number(t.price) > 0).map(t => t.id);
    if (paid.length !== wanted.length) return NextResponse.json({ error: 'Pick paid ticket types from this event' }, { status: 400 });
    tierIds = paid;
  }

  let maxUses: number | null = null;
  if (body.maxUses != null && body.maxUses !== '') {
    maxUses = Math.floor(Number(body.maxUses));
    if (!Number.isFinite(maxUses) || maxUses < 1) return NextResponse.json({ error: 'Use limit must be 1 or more, or left blank' }, { status: 400 });
  }

  let expiresAt: string | null = null;
  if (typeof body.expiresAt === 'string' && body.expiresAt) {
    const t = new Date(body.expiresAt);
    if (Number.isNaN(t.getTime())) return NextResponse.json({ error: 'That expiry date isn’t valid' }, { status: 400 });
    if (t.getTime() <= Date.now()) return NextResponse.json({ error: 'The expiry date must be in the future' }, { status: 400 });
    expiresAt = t.toISOString();
  }

  // A tier promo code (054) with the same text would confuse buyers.
  const [{ count }, { data: clash }] = await Promise.all([
    db.from('discount_codes').select('id', { count: 'exact', head: true }).eq('event_id', id),
    db.from('tier_access_codes').select('id').eq('event_id', id).eq('code', code).maybeSingle(),
  ]);
  if ((count ?? 0) >= MAX_CODES_PER_EVENT) {
    return NextResponse.json({ error: `Up to ${MAX_CODES_PER_EVENT} discount codes per event. Switch an old one off instead.` }, { status: 400 });
  }
  if (clash) return NextResponse.json({ error: `${code} is already a promo code on one of your tickets. Pick a different code.` }, { status: 409 });

  const { data, error } = await db
    .from('discount_codes')
    .insert({ event_id: id, code, kind, value, tier_ids: tierIds, max_uses: maxUses, expires_at: expiresAt })
    .select(`${DISCOUNT_SELECT}, created_at`)
    .single();
  if (error) {
    if (error.code === '23505') return NextResponse.json({ error: `${code} is already a discount code on this event` }, { status: 409 });
    console.error('POST discount code error', error);
    return NextResponse.json({ error: 'Failed to create the discount code' }, { status: 500 });
  }
  return NextResponse.json({ success: true, data: publicRow(data as DiscountCodeRow & { created_at: string }) }, { status: 201 });
}
