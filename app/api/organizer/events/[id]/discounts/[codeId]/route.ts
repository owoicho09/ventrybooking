import { NextRequest, NextResponse } from 'next/server';
import { getAuthUser } from '@/lib/server/auth';
import { getServerSupabase } from '@/lib/supabase/server';
import { DISCOUNT_SELECT, discountPublicRow, ownedEvent, readDiscountFields, type DiscountCodeRow } from '@/lib/server/discountCodes';

type Params = { params: Promise<{ id: string; codeId: string }> };

/**
 * Update a discount code (065): any of { code, kind, value, tierIds, active,
 * maxUses, expiresAt }. Changes apply to future checkouts only: tickets
 * already sold store their own price and discount. Codes are never deleted,
 * because tickets sold keep a link to the code they used.
 */
export async function PATCH(req: NextRequest, { params }: Params) {
  const user = await getAuthUser();
  if (!user || user.role !== 'organizer') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id, codeId } = await params;
  if (!(await ownedEvent(user.sub, id))) return NextResponse.json({ error: 'Event not found' }, { status: 404 });
  const db = getServerSupabase();

  const { data: current } = await db.from('discount_codes').select('id, kind, value, used_count').eq('id', codeId).eq('event_id', id).maybeSingle();
  if (!current) return NextResponse.json({ error: 'Discount code not found' }, { status: 404 });

  const body = await req.json().catch(() => ({})) as Record<string, unknown>;
  const read = await readDiscountFields(db, id, body, { id: current.id, kind: current.kind, value: Number(current.value) });
  if (!read.ok) return NextResponse.json({ error: read.error }, { status: read.status });
  const updates: Record<string, unknown> = { ...read.fields };

  if (typeof body.active === 'boolean') {
    updates.active = body.active;
    updates.deactivated_at = body.active ? null : new Date().toISOString();
  }
  if ('maxUses' in body) {
    if (body.maxUses == null || body.maxUses === '') updates.max_uses = null;
    else {
      const n = Math.floor(Number(body.maxUses));
      if (!Number.isFinite(n) || n < 1) return NextResponse.json({ error: 'Use limit must be 1 or more, or left blank' }, { status: 400 });
      if (n < current.used_count) return NextResponse.json({ error: `This code has already been used ${current.used_count} times` }, { status: 400 });
      updates.max_uses = n;
    }
  }
  if ('expiresAt' in body) {
    if (body.expiresAt == null || body.expiresAt === '') updates.expires_at = null;
    else {
      const t = new Date(String(body.expiresAt));
      if (Number.isNaN(t.getTime())) return NextResponse.json({ error: 'That expiry date isn’t valid' }, { status: 400 });
      updates.expires_at = t.toISOString();
    }
  }
  if (!Object.keys(updates).length) return NextResponse.json({ error: 'Nothing to change' }, { status: 400 });

  const { data, error } = await db
    .from('discount_codes').update(updates).eq('id', codeId).eq('event_id', id)
    .select(`${DISCOUNT_SELECT}, created_at`).single();
  if (error) {
    if (error.code === '23505') return NextResponse.json({ error: `${updates.code} is already a discount code on this event` }, { status: 409 });
    console.error('PATCH discount code error', error);
    return NextResponse.json({ error: 'Failed to update the discount code' }, { status: 500 });
  }
  return NextResponse.json({ success: true, data: discountPublicRow(data as DiscountCodeRow & { created_at: string }) });
}
