import { NextRequest, NextResponse } from 'next/server';
import { isScheduled, fmtGoLive } from '@/lib/goLive';
import { isSalesPaused, salesPausedMessage } from '@/lib/salesPause';
import { getServerSupabase } from '@/lib/supabase/server';
import { initializeFlutterwaveTransaction } from '@/lib/server/flutterwave';
import { buyerTotalForItems } from '@/lib/server/fees';
import { isEmailDomainAllowed } from '@/lib/server/domainRestriction';
import { checkCartAccess } from '@/lib/server/tierAccess';
import { checkDiscountCode, priceCartWithDiscount, type PricedLine } from '@/lib/server/discountCodes';
import { getIp } from '@/lib/server/rateLimit';
import { isPlausibleEmail, normalizeCheckoutEmail } from '@/lib/server/checkoutEmailVerification';
import { v4 as uuidv4 } from 'uuid';

// accessCode: the promo code for a code-gated tier (054), checked server-side.
interface CartItem { tierId: string; quantity: number; accessCode?: string }

export async function POST(req: NextRequest) {
  try {
    const { eventId, items, buyerEmail, buyerName, marketingConsent, ventryMarketingConsent, ref, purchasedByEmail, discountCode } = await req.json();
    // Checkout now shows one box that consents to both lists. A client that
    // still sends the two flags separately (a page loaded before the change)
    // is honoured as-is; otherwise Ventry consent follows the single box.
    const ventryConsent = typeof ventryMarketingConsent === 'boolean' ? ventryMarketingConsent : marketingConsent === true;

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
    // A tier can't appear twice — the buyer should have adjusted one quantity instead.
    if (new Set(cartItems.map(i => i.tierId)).size !== cartItems.length) {
      return NextResponse.json({ error: 'Duplicate ticket tier in order' }, { status: 400 });
    }

    const db = getServerSupabase();

    // Verify event is approved
    const { data: event, error: eventErr } = await db
      .from('events')
      .select('id, event_name, status, organizer_id, allowed_email_domains, goes_live_at, sales_paused_reason, buyer_fee_rate')
      .eq('id', eventId)
      .maybeSingle();

    if (eventErr) {
      console.error('POST /api/checkout event lookup error:', eventErr);
      return NextResponse.json({ error: 'Failed to verify event' }, { status: 500 });
    }
    if (!event || event.status !== 'approved') {
      return NextResponse.json({ error: 'Event is not available for purchase' }, { status: 400 });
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

    // Get every requested tier and check availability. Fetched in one query
    // so a single missing/foreign tier can't sneak a wrong price through.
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
      const remaining = tier.available - tier.sold;
      if (remaining < item.quantity) {
        return NextResponse.json({ error: `Only ${remaining} of "${tier.name}" remaining` }, { status: 400 });
      }
    }

    // Tier gates (promo code / tier email domains). Checked here, before any
    // payment exists; once a buyer has paid, the ticket is always issued even
    // if the organiser switches the code off in the meantime.
    const access = await checkCartAccess(db, {
      eventId,
      email: String(buyerEmail).toLowerCase().trim(),
      ip: getIp(req.headers),
      items: cartItems,
      tierById,
    });
    if (!access.ok) return NextResponse.json({ error: access.error, code: access.code }, { status: access.status });

    // A free tier can still ride along in an otherwise-paid cart — cap it
    // here too, cumulative with any free tickets already claimed for this
    // event, so the per-buyer free-ticket limit can't be bypassed by mixing
    // in a paid tier or by checking out repeatedly in small batches.
    const FREE_TICKET_EVENT_CAP = 2;
    const freeQty = cartItems.reduce((s, i) => {
      const tier = tierById.get(i.tierId)!;
      return tier.price === 0 ? s + i.quantity : s;
    }, 0);
    if (freeQty > 0) {
      const email = buyerEmail.toLowerCase().trim();
      const { count: existingFreeCount, error: countErr } = await db
        .from('tickets')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', eventId)
        .ilike('buyer_email', email)
        .eq('total_paid', 0)
        .in('status', ['valid', 'used']);
      if (countErr) {
        console.error('POST /api/checkout: existing free ticket count error', countErr);
        return NextResponse.json({ error: 'Failed to verify ticket limit' }, { status: 500 });
      }
      const alreadyClaimed = existingFreeCount ?? 0;
      if (alreadyClaimed + freeQty > FREE_TICKET_EVENT_CAP) {
        const remainingAllowed = Math.max(0, FREE_TICKET_EVENT_CAP - alreadyClaimed);
        return NextResponse.json({
          error: remainingAllowed > 0
            ? `Free tickets are limited to ${FREE_TICKET_EVENT_CAP} per person for this event — you can still get ${remainingAllowed} more.`
            : `You've already claimed the maximum of ${FREE_TICKET_EVENT_CAP} free tickets for this event.`,
        }, { status: 400 });
      }
    }

    // Discount code (065): priced here, before any payment exists, at the
    // discounted ticket price. Once paid, the ticket is issued at the price
    // charged even if the organiser switches the code off in the meantime.
    let lines: PricedLine[] = cartItems.map(i => ({ tierId: i.tierId, quantity: i.quantity, unitPrice: Number(tierById.get(i.tierId)!.price), discount: 0 }));
    let discountCodeId: string | undefined;
    if (typeof discountCode === 'string' && discountCode.trim()) {
      const check = await checkDiscountCode(db, { eventId, rawCode: discountCode, ip: getIp(req.headers) });
      if (!check.ok) return NextResponse.json({ error: check.error, code: 'DISCOUNT_INVALID' }, { status: check.status });
      const priced = priceCartWithDiscount(cartItems, tierById, check.row);
      if (!priced.ok) return NextResponse.json({ error: priced.error, code: 'DISCOUNT_INVALID' }, { status: priced.status });
      lines = priced.lines;
      discountCodeId = check.row.id;
    }
    const lineByTier = new Map(lines.map(l => [l.tierId, l]));
    // Discount fields ride along on each cart line, so ticket creation issues
    // each ticket at the price that was charged.
    const discountFields = (tierId: string): { unitPrice?: number; discount?: number; discountCodeId?: string } => {
      const l = lineByTier.get(tierId)!;
      return l.discount > 0 ? { unitPrice: l.unitPrice, discount: l.discount, discountCodeId } : {};
    };

    // The event's buyer share of the fee (062); null = an event created before
    // it (2% with the old cap). Total is rounded up to whole naira. With a
    // discount, the fee is on the discounted price.
    const buyerRate = event.buyer_fee_rate == null ? null : Number(event.buyer_fee_rate);
    const { subtotal, serviceFee, processingFee, total } = buyerTotalForItems(
      lines.map(l => ({ price: l.unitPrice, quantity: l.quantity })),
      buyerRate,
    );
    if (total === 0) {
      return NextResponse.json({ error: 'Use the free checkout endpoint for free tickets' }, { status: 400 });
    }

    const reference = `VTF-${uuidv4().replace(/-/g, '').toUpperCase().slice(0, 12)}`;
    const appUrl = process.env.NEXT_PUBLIC_APP_URL!;

    // Only attribute to an affiliate whose code actually belongs to this event.
    let refCode: string | undefined;
    if (ref) {
      const { data: affiliate, error: refErr } = await db
        .from('affiliates')
        .select('code')
        .eq('code', ref)
        .eq('event_id', eventId)
        .maybeSingle();
      if (refErr) console.error('POST /api/checkout: affiliate lookup error', refErr);
      if (affiliate) refCode = affiliate.code;
    }

    // Initialize the active payment provider transaction.
    const flutterwaveData = await initializeFlutterwaveTransaction({
      email: buyerEmail,
      name: buyerName || '',
      amount: total,
      reference,
      callbackUrl: `${appUrl}/api/flutterwave/callback?ref=${reference}`,
      metadata: {
        eventId,
        items: cartItems.map(i => ({ tierId: i.tierId, quantity: i.quantity, accessCodeId: access.codeIdByTier.get(i.tierId), ...discountFields(i.tierId) })),
        buyerEmail,
        buyerName:        buyerName || '',
        marketingConsent: marketingConsent === true,
        ventryMarketingConsent: ventryConsent,
        subtotal,
        serviceFee,
        processingFee,
        total,
        refCode,
        // Only set when a signed-in buyer checks out for a different email
        // than their own — see createTicketFromPayment.
        purchasedByEmail: typeof purchasedByEmail === 'string' && purchasedByEmail.trim().toLowerCase() !== buyerEmail.trim().toLowerCase()
          ? purchasedByEmail.trim().toLowerCase()
          : undefined,
      },
    });

    // Create a pending order record — non-critical; webhook is source of truth.
    // One row per event covers the whole cart via the `items` JSONB column;
    // tier_id/quantity are kept populated with the first line for any code
    // that still reads those columns directly.
    try {
      await db.from('pending_orders').insert({
        reference,
        event_id:          eventId,
        tier_id:           cartItems[0].tierId,
        quantity:          cartItems[0].quantity,
        items:             cartItems.map(i => {
          const d = discountFields(i.tierId);
          return {
            tier_id: i.tierId, quantity: i.quantity, access_code_id: access.codeIdByTier.get(i.tierId) ?? null,
            ...(d.discountCodeId ? { unit_price: d.unitPrice, discount: d.discount, discount_code_id: d.discountCodeId } : {}),
          };
        }),
        buyer_email:       buyerEmail,
        buyer_name:        buyerName || '',
        subtotal,
        service_fee:       serviceFee,
        processing_fee:    processingFee,
        total,
        organizer_id:      event.organizer_id,
        marketing_consent: marketingConsent === true,
        ventry_marketing_consent: ventryConsent,
        created_at:        new Date().toISOString(),
      });
    } catch { /* non-critical */ }

    return NextResponse.json({
      success: true,
      data: {
        authorizationUrl: flutterwaveData.link,
        reference,
      },
    });
  } catch (err) {
    console.error('POST /api/checkout error', err);
    return NextResponse.json({
      error: process.env.NODE_ENV === 'development' && err instanceof Error
        ? err.message
        : 'Failed to initialize payment',
    }, { status: 500 });
  }
}

// Ticket creation can render IJGB visa tickets and send the ticket email
// (with retries) inside this request.
export const maxDuration = 60;
