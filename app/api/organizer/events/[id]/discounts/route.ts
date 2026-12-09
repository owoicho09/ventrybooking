import { NextRequest, NextResponse } from 'next/server';
import { getAuthUser } from '@/lib/server/auth';
import { getServerSupabase } from '@/lib/supabase/server';
import { DISCOUNT_SELECT, discountPublicRow as publicRow, ownedEvent, readDiscountFields, type DiscountCodeRow } from '@/lib/server/discountCodes';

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
  const read = await readDiscountFields(db, id, body);
  if (!read.ok) return NextResponse.json({ error: read.error }, { status: read.status });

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

  const { count } = await db.from('discount_codes').select('id', { count: 'exact', head: true }).eq('event_id', id);
  if ((count ?? 0) >= MAX_CODES_PER_EVENT) {
    return NextResponse.json({ error: `Up to ${MAX_CODES_PER_EVENT} discount codes per event. Switch an old one off instead.` }, { status: 400 });
  }

  const code = read.fields.code!;
  const { data, error } = await db
    .from('discount_codes')
    .insert({ event_id: id, ...read.fields, max_uses: maxUses, expires_at: expiresAt })
    .select(`${DISCOUNT_SELECT}, created_at`)
    .single();
  if (error) {
    if (error.code === '23505') return NextResponse.json({ error: `${code} is already a discount code on this event` }, { status: 409 });
    console.error('POST discount code error', error);
    return NextResponse.json({ error: 'Failed to create the discount code' }, { status: 500 });
  }
  return NextResponse.json({ success: true, data: publicRow(data as DiscountCodeRow & { created_at: string }) }, { status: 201 });
}
