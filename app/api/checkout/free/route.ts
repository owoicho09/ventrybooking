import { NextRequest, NextResponse, after } from 'next/server';
import { isScheduled, fmtGoLive } from '@/lib/goLive';
import { isSalesPaused, salesPausedMessage } from '@/lib/salesPause';
import { getServerSupabase } from '@/lib/supabase/server';
import { generateTicketId, generateRefundCode } from '@/lib/server/ids';
import { sendTicketEmail } from '@/lib/server/email';
import { notify } from '@/lib/server/notify';
import { isEmailDomainAllowed } from '@/lib/server/domainRestriction';
import { checkCartAccess } from '@/lib/server/tierAccess';
import { getIp } from '@/lib/server/rateLimit';
import { isPlausibleEmail, normalizeCheckoutEmail } from '@/lib/server/checkoutEmailVerification';
import { randomBytes } from 'crypto';
import { recordCheckoutConsent } from '@/lib/server/marketingConsent';

// accessCode: the promo code for a code-gated tier (054), checked server-side.
interface CartItem { tierId: string; quantity: number; accessCode?: string }

export async function POST(req: NextRequest) {
  try {
    const { eventId, items, buyerEmail, buyerName, marketingConsent, ventryMarketingConsent, ref, purchasedByEmail } = await req.json();

    if (!eventId || !Array.isArray(items) || items.length === 0 || !buyerEmail) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }
    if (!isPlausibleEmail(normalizeCheckoutEmail(buyerEmail))) {
      return NextResponse.json({ error: 'Please enter a valid email address.' }, { status: 400 });
    }
    const cartItems = items as CartItem[];
    for (const item of cartItems) {
      if (!item.tierId || !item.quantity || item.quantity < 1 || item.quantity > 10) {
        return NextResponse.json({ error: 'Each ticket tier must have a quantity between 1 and 10' }, { status: 400 });
      }
    }
    if (new Set(cartItems.map(i => i.tierId)).size !== cartItems.length) {
      return NextResponse.json({ error: 'Duplicate ticket tier in order' }, { status: 400 });
    }

    const db = getServerSupabase();
    const email = buyerEmail.toLowerCase().trim();

    const { data: event } = await db
      .from('events')
      .select('id, event_name, date, time, event_mode, venue, status, organizer_id, banner_url, allowed_email_domains, goes_live_at, sales_paused_reason')
      .eq('id', eventId)
      .maybeSingle();

    if (!event || event.status !== 'approved') {
      return NextResponse.json({ error: 'Event is not available' }, { status: 400 });
    }
    if (isScheduled(event.goes_live_at)) {
      return NextResponse.json({ error: `Tickets go on sale ${fmtGoLive(event.goes_live_at as string)}` }, { status: 400 });
    }
    if (isSalesPaused(event.sales_paused_reason)) {
      return NextResponse.json({ error: salesPausedMessage(event.sales_paused_reason) }, { status: 400 });
    }
    if (!isEmailDomainAllowed(buyerEmail, event.allowed_email_domains)) {
      return NextResponse.json(
        { error: `This event is restricted to ${(event.allowed_email_domains as string[]).map(d => `@${d}`).join(' or ')} email addresses.` },
        { status: 403 },
      );
    }

    // Cap is per buyer per event, cumulative across every free order they've
    // already placed — not just per checkout — otherwise a buyer can rack up
    // as many as they want by checking out repeatedly in small batches.
    const FREE_TICKET_EVENT_CAP = 2;
    const requestedQty = cartItems.reduce((s, i) => s + i.quantity, 0);
    const { count: existingFreeCount, error: countErr } = await db
      .from('tickets')
      .select('id', { count: 'exact', head: true })
      .eq('event_id', eventId)
      .ilike('buyer_email', email)
      .eq('total_paid', 0)
      .in('status', ['valid', 'used']);
    if (countErr) {
      console.error('POST /api/checkout/free: existing free ticket count error', countErr);
      return NextResponse.json({ error: 'Failed to verify ticket limit' }, { status: 500 });
    }
    const alreadyClaimed = existingFreeCount ?? 0;
    if (alreadyClaimed + requestedQty > FREE_TICKET_EVENT_CAP) {
      const remainingAllowed = Math.max(0, FREE_TICKET_EVENT_CAP - alreadyClaimed);
      return NextResponse.json({
        error: remainingAllowed > 0
          ? `Free tickets are limited to ${FREE_TICKET_EVENT_CAP} per person for this event — you can still get ${remainingAllowed} more.`
          : `You've already claimed the maximum of ${FREE_TICKET_EVENT_CAP} free tickets for this event.`,
      }, { status: 400 });
    }

    const { data: tiers } = await db
      .from('ticket_tiers')
      .select('id, name, price, available, sold, requires_code, allowed_email_domains')
      .in('id', cartItems.map(i => i.tierId))
      .eq('event_id', eventId)
      .eq('hidden', false);

    const tierById = new Map((tiers ?? []).map(t => [t.id, t]));
    for (const item of cartItems) {
      const tier = tierById.get(item.tierId);
      if (!tier) {
        return NextResponse.json({ error: 'Ticket tier not found or no longer on sale' }, { status: 404 });
      }
      if (tier.price !== 0) {
        return NextResponse.json({ error: `"${tier.name}" is not free — checkout requires payment` }, { status: 400 });
      }
      const remaining = tier.available - tier.sold;
      if (remaining < item.quantity) {
        return NextResponse.json({ error: `Only ${remaining} of "${tier.name}" remaining` }, { status: 400 });
      }
    }

    // Tier gates (promo code / tier email domains).
    const access = await checkCartAccess(db, { eventId, email, ip: getIp(req.headers), items: cartItems, tierById });
    if (!access.ok) return NextResponse.json({ error: access.error, code: access.code }, { status: access.status });

    const purchasedAt  = new Date().toISOString();
    const consent      = marketingConsent === true;
    // One checkout box now consents to both lists; separately-sent flags from
    // a page loaded before the change are honoured as-is.
    const ventryConsent = typeof ventryMarketingConsent === 'boolean' ? ventryMarketingConsent : consent;
    // Pseudo-reference for free orders (no payment transaction)
    const reference   = `FREE-${randomBytes(6).toString('hex').toUpperCase()}`;

    // Only recorded when a signed-in buyer checks out for a different
    // email than their own — buyer_email (who the ticket belongs to) is
    // never touched by this, it just lets that buyer's own /account also
    // surface an order they bought for someone else.
    const purchasedBy = typeof purchasedByEmail === 'string' && purchasedByEmail.trim().toLowerCase() !== email
      ? purchasedByEmail.trim().toLowerCase()
      : null;

    const ticketIds: string[]   = [];
    const refundCodes: string[] = [];
    const rows: Record<string, unknown>[] = [];
    for (const item of cartItems) {
      for (let i = 0; i < item.quantity; i++) {
        const id = generateTicketId();
        const refundCode = generateRefundCode();
        ticketIds.push(id);
        refundCodes.push(refundCode);
        rows.push({
          id,
          event_id:           eventId,
          tier_id:            item.tierId,
          access_code_id:     access.codeIdByTier.get(item.tierId) ?? null,
          organizer_id:       event.organizer_id,
          buyer_name:         buyerName?.trim() || email,
          buyer_email:        email,
          quantity:           1,
          total_paid:         0,
          status:             'valid',
          purchased_at:       purchasedAt,
          refund_code:        refundCode,
          qr_token:           id,
          paystack_reference: reference,
          marketing_consent:  consent,
          ventry_marketing_consent: ventryConsent,
          purchased_by_email: purchasedBy,
        });
      }
    }

    // Claim the seats before issuing anything (064). The check above is only
    // a friendly early answer; this is the one that holds when many people
    // claim at once, because it checks and counts in a single update.
    const claimed: { tierId: string; quantity: number }[] = [];
    const releaseClaimed = () => Promise.all(
      claimed.map(c => db.rpc('release_tier_seats', { p_tier_id: c.tierId, p_amount: c.quantity })),
    );
    for (const item of cartItems) {
      const { data: ok, error: claimErr } = await db.rpc('claim_tier_seats', { p_tier_id: item.tierId, p_amount: item.quantity });
      if (claimErr || ok !== true) {
        await releaseClaimed();
        if (claimErr) {
          console.error('POST /api/checkout/free claim error', claimErr);
          return NextResponse.json({ error: 'Failed to reserve tickets. Please try again.' }, { status: 500 });
        }
        const name = tierById.get(item.tierId)?.name ?? 'this ticket';
        return NextResponse.json({ error: `Sorry, "${name}" just ran out.` }, { status: 409 });
      }
      claimed.push({ tierId: item.tierId, quantity: item.quantity });
    }

    const { error: insertErr } = await db.from('tickets').insert(rows);
    if (insertErr) {
      await releaseClaimed();
      console.error('POST /api/checkout/free ticket insert error', insertErr);
      return NextResponse.json({ error: 'Failed to create tickets' }, { status: 500 });
    }

    // Marketing consent — free checkout bypasses createTicketFromPayment, so
    // both list writes happen here instead.
    if (consent || ventryConsent) {
      await recordCheckoutConsent(db, {
        organizerId: event.organizer_id,
        eventId,
        email,
        name:        buyerName ?? null,
        organizer:   consent,
        ventry:      ventryConsent,
      });
    }

    // Free orders never touch Paystack/the webhook, so credit the affiliate here —
    // one buy per completed order, not per ticket. Only if the ref actually
    // belongs to this event.
    if (ref) {
      try {
        const { data: affiliate, error: lookupErr } = await db
          .from('affiliates')
          .select('code')
          .eq('code', ref)
          .eq('event_id', eventId)
          .maybeSingle();
        if (lookupErr) console.error('free checkout: affiliate lookup rpc error', lookupErr);
        if (affiliate) {
          (async () => {
            try {
              const { error } = await db.rpc('increment_affiliate_buys', { p_code: affiliate.code, p_amount: 1 });
              if (error) console.error('free checkout: affiliate credit rpc error', error);
            } catch (err) {
              console.error('free checkout: affiliate credit error', err);
            }
          })();
        }
      } catch (err) {
        console.error('free checkout: affiliate lookup error', err);
      }
    }

    const totalQty = cartItems.reduce((s, i) => s + i.quantity, 0);
    const tierSummary = cartItems.map(i => `${i.quantity} × ${tierById.get(i.tierId)!.name}`).join(', ');

    notify(
      { type: 'organizer', id: event.organizer_id },
      {
        notifType: 'purchase',
        title:     `${totalQty} free ticket${totalQty > 1 ? 's' : ''} claimed — ${event.event_name}`,
        body:      `${buyerName?.trim() || email} claimed ${tierSummary} (free)`,
        link:      '/organizer/dashboard',
      },
    ).catch(console.error);

    // after(): respond to the buyer immediately but keep the function alive
    // until the email (and any IJGB visa render) has actually been sent —
    // a bare un-awaited promise can be frozen mid-send on serverless.
    after(() => sendTicketEmail({
      to:          email,
      buyerName:   buyerName?.trim() || '',
      tickets:     rows.map((r, i) => ({
        ticketId:   ticketIds[i],
        refundCode: refundCodes[i],
        tierName:   tierById.get(r.tier_id as string)!.name,
      })),
      paystackRef: reference,
      eventName:   event.event_name,
      eventId,
      eventDate:   event.date,
      eventVenue:  event.venue,
      eventMode:   event.event_mode,
      totalPaid:   0,
      bannerUrl:   event.banner_url,
    }).catch(err => console.error('free checkout: email error', err)));

    return NextResponse.json({
      success: true,
      data: { ticketId: ticketIds[0], reference },
    });
  } catch (err) {
    console.error('POST /api/checkout/free error', err);
    return NextResponse.json({ error: 'Failed to process free checkout' }, { status: 500 });
  }
}

// Ticket creation can render IJGB visa tickets and send the ticket email
// (with retries) inside this request.
export const maxDuration = 60;
