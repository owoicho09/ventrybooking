import { NextRequest, NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { getIp } from '@/lib/server/rateLimit';
import { checkDiscountCode, ruleOf, usesLeft } from '@/lib/server/discountCodes';
import { discountLabel } from '@/lib/discount';
import { isScheduled } from '@/lib/goLive';

/**
 * Buyer applies a discount code at checkout (065). Returns the rule so the
 * page can show the new prices; paid checkout prices the order again itself,
 * so a page that fakes this answer gains nothing.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: eventId } = await params;
    const { code } = await req.json().catch(() => ({})) as { code?: unknown };
    const db = getServerSupabase();

    const { data: ev } = await db.from('events').select('id, status, goes_live_at').eq('id', eventId).maybeSingle();
    if (!ev || ev.status !== 'approved' || isScheduled(ev.goes_live_at)) {
      return NextResponse.json({ error: 'This event isn’t on sale' }, { status: 404 });
    }

    const res = await checkDiscountCode(db, { eventId, rawCode: code, ip: getIp(req.headers) });
    if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });

    const rule = ruleOf(res.row);
    return NextResponse.json({
      success: true,
      data: {
        code: res.row.code,
        kind: rule.kind,
        value: rule.value,
        tierIds: rule.tierIds,
        label: discountLabel(rule),
        usesLeft: usesLeft(res.row),
      },
    });
  } catch (err) {
    console.error('POST /api/events/[id]/discount error', err);
    return NextResponse.json({ error: 'Something went wrong. Try again.' }, { status: 500 });
  }
}
