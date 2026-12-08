import { getServerSupabase } from '@/lib/supabase/server';
import { generateTicketId, generateRefundCode } from '@/lib/server/ids';
import { sendTicketEmail } from '@/lib/server/email';
import { calculateFees, serviceFeePerTicket, PLATFORM_FEE_RATE } from '@/lib/server/fees';
import { notify } from '@/lib/server/notify';
import { recordCheckoutConsent } from '@/lib/server/marketingConsent';
import { recordAffiliateCommissionIfApplicable } from '@/lib/server/affiliateCommission';

export interface CartItem {
  tierId: string;
  quantity: number;
  /** Promo code the tier was unlocked with (054), for organiser reporting. */
  accessCodeId?: string | null;
  /** Discount code (065): the price charged per ticket and what was taken off it. */
  discountCodeId?: string | null;
  unitPrice?: number | null;
  discount?: number | null;
}

/** Reads the discount fields from a stored cart line (camelCase or snake_case). */
export function discountFieldsOf(row: Record<string, unknown>): Pick<CartItem, 'discountCodeId' | 'unitPrice' | 'discount'> {
  const id = typeof row.discountCodeId === 'string' ? row.discountCodeId : typeof row.discount_code_id === 'string' ? row.discount_code_id : null;
  const unit = Number(row.unitPrice ?? row.unit_price);
  const off = Number(row.discount);
  return id && Number.isFinite(unit) && Number.isFinite(off) && off > 0
    ? { discountCodeId: id, unitPrice: unit, discount: off }
    : {};
}

export interface PaymentData {
  reference: string;
  eventId: string;
  items: CartItem[];
  totalPaidKobo: number;
  buyerEmail?: string;
  buyerName?: string;
  customerEmail?: string;
  marketingConsent?: boolean;
  ventryMarketingConsent?: boolean;
  refCode?: string;
  /** Set only when a signed-in buyer checked out for a different email than
   * their own — buyer_email (who the ticket belongs to) is untouched by
   * this, it just lets that buyer's own /account also surface the order. */
  purchasedByEmail?: string;
  /** Paystack's `paid_at` for this transaction, when known. The ticket row
   * is often created well after the charge actually completed — a delayed
   * webhook, or reconcile.ts recovering a stuck checkout days later — so
   * this is preferred over "now" for purchased_at wherever the caller has
   * it, keeping the buyer-facing purchase time accurate to when they paid. */
  paidAt?: string;
}

/**
 * Idempotently creates individual ticket records from a verified Paystack payment.
 * One row is inserted per ticket — an order of 2 Regular + 1 VIP creates three rows
 * with separate IDs, QR codes, and refund codes across their respective tiers.
 * Returns the first ticket ID or null on failure.
 *
 * Idempotency is enforced atomically via the `purchases` table: the first call
 * claims the paystack_reference with a PRIMARY KEY INSERT. Any concurrent or
 * duplicate call receives a unique_violation (23505) and short-circuits.
 * This eliminates the webhook + callback race condition.
 */
export async function createTicketFromPayment(p: PaymentData): Promise<string | null> {
  const db = getServerSupabase();

  // ── Atomic idempotency claim ─────────────────────────────────────
  const { error: claimErr } = await db
    .from('purchases')
    .insert({ paystack_reference: p.reference, created_at: new Date().toISOString() });

  if (claimErr) {
    if (claimErr.code === '23505') {
      const { data: first } = await db
        .from('tickets')
        .select('id')
        .eq('paystack_reference', p.reference)
        .order('purchased_at', { ascending: true })
        .limit(1)
        .maybeSingle();
      if (!first) {
        // Reference was claimed by an earlier call that then failed before
        // inserting a ticket. reconcilePendingOrders() retries these
        // "stuck claim" references directly via createTicketFromClaimedPayment
        // (bypassing this claim step, since it's already taken), so this is
        // surfaced but not permanently stuck.
        console.error('createTicketFromPayment: reference claimed but no ticket exists', p.reference);
        await notifyAdminFailure(p, 'Payment claimed but no ticket was created on a prior attempt (stuck claim). Will be retried automatically.');
      }
      return first?.id ?? null;
    }
    console.error('createTicketFromPayment: purchases insert error', claimErr);
    await notifyAdminFailure(p, `Failed to claim payment reference: ${claimErr.message}`);
    return null;
  }

  return createTicketFromClaimedPayment(p);
}

/**
 * Builds and inserts ticket rows for a payment whose `purchases` idempotency
 * claim already exists — either because createTicketFromPayment just made it,
 * or because reconcilePendingOrders() is retrying a "stuck claim" (a prior
 * attempt claimed the reference then failed before any ticket was inserted).
 *
 * Callers are expected to have already confirmed no ticket exists for this
 * reference, but this re-checks it directly rather than trusting that: the
 * 2026-09-08 incident showed reconcilePendingOrders()'s own exclusion check
 * (querying `tickets` for already-recovered references) can silently come
 * back empty — e.g. a transient query failure on a large `.in()` batch — and
 * without a check here that reprocesses every "stuck claim" reference as if
 * it were genuinely missing, duplicating tickets (and double-counting the
 * organizer's payout and tier sold-count) for orders that had already been
 * fulfilled days earlier.
 */
export async function createTicketFromClaimedPayment(p: PaymentData): Promise<string | null> {
  const db = getServerSupabase();

  const { data: existing } = await db
    .from('tickets')
    .select('id')
    .eq('paystack_reference', p.reference)
    .order('purchased_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (existing) return existing.id;

  const items = (p.items ?? []).filter(i => i.tierId && i.quantity > 0);
  if (items.length === 0) {
    console.error('createTicketFromPayment: no items in payment', p.reference);
    await notifyAdminFailure(p, 'Payment claimed but carried no ticket line items.');
    return null;
  }

  // ── Fetch event and every requested tier in parallel ────────────
  const [{ data: eventRow, error: eventErr }, { data: tierRows, error: tierErr }] = await Promise.all([
    db.from('events')
      .select('event_name, date, time, event_mode, venue, organizer_id, banner_url, buyer_fee_rate, host_fee_rate')
      .eq('id', p.eventId)
      .maybeSingle(),
    db.from('ticket_tiers')
      .select('id, name, price')
      .in('id', items.map(i => i.tierId)),
  ]);

  if (eventErr || tierErr) {
    console.error('createTicketFromPayment: DB error', { eventErr, tierErr });
    await notifyAdminFailure(p, `Payment claimed but event/tier lookup failed: ${eventErr?.message || tierErr?.message}`);
    return null;
  }
  const tierById = new Map((tierRows ?? []).map(t => [t.id, t]));
  const missingTier = items.find(i => !tierById.has(i.tierId));
  if (!eventRow || missingTier) {
    console.error('createTicketFromPayment: event or tier not found', { eventId: p.eventId, items });
    await notifyAdminFailure(p, `Payment claimed but event/tier no longer exists (eventId: ${p.eventId}).`);
    return null;
  }

  const { data: orgRow } = await db
    .from('users')
    .select('name, platform_fee_rate')
    .eq('id', eventRow.organizer_id)
    .maybeSingle();

  const email        = (p.buyerEmail || p.customerEmail || '').toLowerCase().trim();
  const purchasedAt  = p.paidAt || new Date().toISOString();
  const consent      = p.marketingConsent === true;
  const ventryConsent = p.ventryMarketingConsent === true;
  // A stale checkout recovered by reconcile.ts can surface days or weeks after
  // the event happened (see the 2026-09-08 WildOut incident: a 5-day gap in
  // the recovery cron let ~130 paid-but-ticketless orders pile up, then one
  // sweep created and emailed all of them at once for an event already over).
  // Still record the ticket — the buyer did pay and may be owed a refund —
  // but don't send them a "here's your ticket" email for an event they can
  // no longer attend; flag it for admin follow-up instead.
  const isPastEvent = new Date(`${eventRow.date}T${eventRow.time || '23:59:59'}`).getTime() < Date.now();

  // Flatten items into one row per individual ticket, each carrying its own
  // tier's subtotal/service fee. The processing fee is order-level (Paystack's
  // rate/threshold/cap apply to the single amount actually charged, not per
  // tier), so it's prorated across every ticket by its share of the combined
  // pre-processing amount, with the very last ticket absorbing whatever
  // rounding remainder is left — same pattern the single-tier code used
  // within one tier, just generalized across tiers of differing price.
  // Fee split (062): the event's buyer and host shares; events created before
  // it use the standard 2% buyer fee (with its old cap) and the organiser's own rate.
  const buyerRate = eventRow.buyer_fee_rate == null ? null : Number(eventRow.buyer_fee_rate);
  const hostRate  = eventRow.host_fee_rate == null ? (orgRow?.platform_fee_rate ?? PLATFORM_FEE_RATE) : Number(eventRow.host_fee_rate);
  type TicketUnit = {
    tierId: string; tierName: string; subtotal: number; serviceFee: number; accessCodeId: string | null;
    discountCodeId: string | null; discount: number | null;
  };
  const units: TicketUnit[] = [];
  const discountUses = new Map<string, { codeId: string; tierId: string; tickets: number; amount: number }>();
  for (const item of items) {
    const tier = tierById.get(item.tierId)!;
    // Discount (065): the price charged at checkout, as long as it is a real
    // reduction on this tier's price that adds back up to it.
    const listPrice = Number(tier.price);
    const discounted = !!item.discountCodeId
      && typeof item.unitPrice === 'number' && typeof item.discount === 'number'
      && item.discount > 0 && item.unitPrice > 0 && item.unitPrice < listPrice
      && Math.abs(item.unitPrice + item.discount - listPrice) < 0.005;
    const price = discounted ? item.unitPrice! : listPrice;
    const serviceFee = serviceFeePerTicket(price, buyerRate);
    for (let i = 0; i < item.quantity; i++) {
      units.push({
        tierId: item.tierId, tierName: tier.name, subtotal: price, serviceFee,
        accessCodeId: typeof item.accessCodeId === 'string' ? item.accessCodeId : null,
        discountCodeId: discounted ? item.discountCodeId! : null,
        discount: discounted ? item.discount! : null,
      });
    }
    if (discounted) {
      discountUses.set(item.tierId, { codeId: item.discountCodeId!, tierId: item.tierId, tickets: item.quantity, amount: item.discount! * item.quantity });
    }
  }

  const subtotal        = units.reduce((s, u) => s + u.subtotal, 0);
  const totalServiceFee = units.reduce((s, u) => s + u.serviceFee, 0);
  const preProcessingTotal = subtotal + totalServiceFee;
  const { fee, net } = calculateFees(subtotal, hostRate);

  const ticketIds: string[]   = [];
  const refundCodes: string[] = [];
  for (let i = 0; i < units.length; i++) {
    ticketIds.push(generateTicketId());
    refundCodes.push(generateRefundCode());
  }

  let allocatedKobo = 0;
  const rows = units.map((unit, i) => {
    const unitPreProcessing = unit.subtotal + unit.serviceFee;
    const isLast = i === units.length - 1;
    const totalPaidKobo = isLast
      ? p.totalPaidKobo - allocatedKobo
      : Math.floor(p.totalPaidKobo * (preProcessingTotal > 0 ? unitPreProcessing / preProcessingTotal : 1 / units.length));
    if (!isLast) allocatedKobo += totalPaidKobo;
    const totalPaid = totalPaidKobo / 100;

    return {
      id:                  ticketIds[i],
      event_id:            p.eventId,
      tier_id:             unit.tierId,
      access_code_id:      unit.accessCodeId,
      discount_code_id:    unit.discountCodeId,
      discount_amount:     unit.discount,
      organizer_id:        eventRow.organizer_id,
      buyer_name:          p.buyerName || email,
      buyer_email:         email,
      quantity:            1,
      total_paid:          totalPaid,
      // Exact breakdown, persisted so refunds never need to reverse-engineer
      // it from total_paid. processing_fee absorbs the per-ticket proration
      // remainder, so the three columns always sum exactly to total_paid.
      subtotal:            unit.subtotal,
      service_fee:         unit.serviceFee,
      host_fee_rate:       hostRate,
      // service_fee is exact and can carry fractions of a kobo (e.g. 2.5% of
      // ₦999); trim float noise so the three columns still sum to total_paid.
      processing_fee:      Math.round((totalPaid - unit.subtotal - unit.serviceFee) * 10000) / 10000,
      status:              'valid',
      purchased_at:        purchasedAt,
      refund_code:         refundCodes[i],
      qr_token:            ticketIds[i],
      paystack_reference:  p.reference,
      marketing_consent:   consent,
      ventry_marketing_consent: ventryConsent,
      purchased_by_email:  p.purchasedByEmail && p.purchasedByEmail.toLowerCase() !== email ? p.purchasedByEmail.toLowerCase() : null,
    };
  });

  const { error: insertErr } = await db.from('tickets').insert(rows);
  if (insertErr) {
    console.error('createTicketFromPayment: tickets insert error', insertErr);
    await notifyAdminFailure(p, `Payment claimed but ticket insert failed: ${insertErr.message}`);
    return null;
  }

  await Promise.all([
    ...items.map(item => db.rpc('increment_tier_sold', { tier_id: item.tierId, amount: item.quantity })),
    ...[...discountUses.values()].map(u => db.rpc('record_discount_use', { p_code_id: u.codeId, p_tier_id: u.tierId, p_tickets: u.tickets, p_amount: u.amount })
      .then(({ error }) => { if (error) console.error('createTicketFromPayment: record_discount_use error', error); })),
    upsertPayout(db, p.eventId, eventRow, orgRow?.name ?? '', subtotal, fee, net),
    recordAffiliateCommissionIfApplicable(db, {
      organizerId: eventRow.organizer_id,
      eventId: p.eventId,
      eventName: eventRow.event_name,
      grossAmount: subtotal,
    }),
  ]);

  // Marketing consent — organiser's Audience and/or Ventry's list, each only
  // if consented to. Awaited (it never throws) so a serverless runtime can't
  // cut the write off after the response.
  if (consent || ventryConsent) {
    await recordCheckoutConsent(db, {
      organizerId: eventRow.organizer_id,
      eventId:     p.eventId,
      email,
      name:        p.buyerName || null,
      organizer:   consent,
      ventry:      ventryConsent,
    });
  }

  if (p.refCode) {
    // One buy per completed order, not per ticket. This only runs on the real
    // creation path above (never on the idempotent-duplicate short-circuit),
    // so a webhook retry can't double-credit the affiliate.
    (async () => {
      try {
        const { error } = await db.rpc('increment_affiliate_buys', { p_code: p.refCode, p_amount: 1 });
        if (error) console.error('createTicketFromPayment: affiliate credit rpc error', error);
      } catch (err) {
        console.error('createTicketFromPayment: affiliate credit error', err);
      }
    })();
  }

  const totalQty = units.length;
  const tierCounts = new Map<string, number>();
  for (const u of units) tierCounts.set(u.tierName, (tierCounts.get(u.tierName) ?? 0) + 1);
  const tierSummary = Array.from(tierCounts.entries()).map(([name, n]) => `${n} × ${name}`).join(', ');

  notify(
    { type: 'organizer', id: eventRow.organizer_id },
    {
      notifType: 'purchase',
      title:     `${totalQty} ticket${totalQty > 1 ? 's' : ''} sold — ${eventRow.event_name}`,
      body:      `${p.buyerName || email} purchased ${tierSummary}`,
      link:      '/organizer/dashboard',
    },
  ).catch(err => console.error('createTicketFromPayment: notify error', err));

  if (isPastEvent) {
    notify(
      { type: 'admin' },
      {
        notifType: 'past_event_recovery',
        title:     `Recovered payment for a past event — ${eventRow.event_name}`,
        body:      `${p.buyerName || email} (${email}) paid for ${totalQty} ticket(s) to "${eventRow.event_name}" (${eventRow.date}), but the charge was only recovered after the event already happened. No ticket email was sent — review for a refund. Ticket: ${ticketIds[0]}.`,
        link:      `/admin/buyers?search=${encodeURIComponent(email)}`,
      },
    ).catch(err => console.error('createTicketFromPayment: notify-admin error', err));
  } else {
    try {
      await sendTicketEmail({
        to:          email,
        buyerName:   p.buyerName || '',
        tickets:     rows.map((r, i) => ({ ticketId: r.id, refundCode: refundCodes[i], tierName: units[i].tierName })),
        paystackRef: p.reference,
        eventName:   eventRow.event_name,
        eventDate:   eventRow.date,
        eventVenue:  eventRow.venue,
        eventMode:   eventRow.event_mode,
        subtotal:      subtotal,
        serviceFee:    totalServiceFee,
        processingFee: (p.totalPaidKobo / 100) - subtotal - totalServiceFee,
        totalPaid:   p.totalPaidKobo / 100,
        bannerUrl:   eventRow.banner_url,
        eventId:     p.eventId,
      });
    } catch (err) {
      console.error('createTicketFromPayment: email error (ticket created)', { ticketId: ticketIds[0], email, err });
      notify(
        { type: 'admin' },
        {
          notifType: 'email_failed',
          title:     `Ticket email failed — ${eventRow.event_name}`,
          body:      `${p.buyerName || email} (${email}) bought ${totalQty} ticket(s) but the confirmation email failed to send. Ticket: ${ticketIds[0]}. Resend it from the ticket's admin page.`,
          link:      `/admin/buyers?search=${encodeURIComponent(email)}`,
        },
      ).catch(notifyErr => console.error('createTicketFromPayment: notify-admin error', notifyErr));
    }
  }

  return ticketIds[0];
}

function notifyAdminFailure(p: PaymentData, reason: string): Promise<void> {
  const email = (p.buyerEmail || p.customerEmail || '').toLowerCase().trim();
  return notify(
    { type: 'admin' },
    {
      notifType: 'ticket_creation_failed',
      title:     `Ticket creation failed — ${p.reference}`,
      body:      `${p.buyerName || email} (${email}) paid but no ticket was created. ${reason}`,
      link:      `/admin/buyers?search=${encodeURIComponent(email)}`,
    },
  ).catch(err => console.error('notifyAdminFailure: notify error', err));
}

async function upsertPayout(
  db: ReturnType<typeof getServerSupabase>,
  eventId: string,
  eventRow: { event_name: string; date: string; organizer_id: string },
  organizerName: string,
  subtotal: number,
  fee: number,
  net: number,
) {
  await db.rpc('upsert_payout', {
    p_event_id:       eventId,
    p_organizer_id:   eventRow.organizer_id,
    p_organizer_name: organizerName,
    p_event_name:     eventRow.event_name,
    p_date:           eventRow.date,
    p_gross:          subtotal,
    p_fee:            fee,
    p_net:            net,
  });
}

/**
 * Resends the ticket confirmation email for one ticket (and every sibling
 * ticket from the same Paystack transaction) to the buyer_email on file.
 * `email` must match (case-insensitive) the ticket's buyer_email — this is
 * the shared body behind the buyer-facing resend endpoint and the support
 * agent's resend_ticket_email tool, so both enforce the same check.
 */
export async function resendTicketByReference(
  ticketId: string,
  email: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const db = getServerSupabase();

  const { data: anchor, error } = await db
    .from('tickets')
    .select(`
      id, event_id, buyer_name, buyer_email, paystack_reference, total_paid,
      event:events!tickets_event_id_fkey(event_name, date, venue, event_mode, banner_url),
      tier:ticket_tiers!tickets_tier_id_fkey(name)
    `)
    .eq('id', ticketId)
    .ilike('buyer_email', email.trim())
    .maybeSingle();

  if (error) {
    console.error('resendTicketByReference error:', error);
    return { ok: false, reason: 'Failed to find ticket' };
  }
  if (!anchor) {
    return { ok: false, reason: 'Ticket not found or email mismatch' };
  }

  type EvRow   = { event_name: string; date: string; venue: string; event_mode?: 'physical' | 'online'; banner_url: string | null };
  type TierRow = { name: string };
  const evRaw   = anchor.event as EvRow[]   | EvRow   | null | undefined;
  const tierRaw = anchor.tier  as TierRow[] | TierRow | null | undefined;
  const ev         = (Array.isArray(evRaw)   ? evRaw[0]   : evRaw)   ?? null;
  const anchorTier = (Array.isArray(tierRaw) ? tierRaw[0] : tierRaw) ?? null;

  // Fetch all tickets that belong to the same Paystack transaction so the
  // resent email contains every QR code the buyer paid for.
  const { data: siblings } = await db
    .from('tickets')
    .select('id, refund_code, total_paid, tier:ticket_tiers!tickets_tier_id_fkey(name)')
    .eq('paystack_reference', anchor.paystack_reference)
    .order('purchased_at', { ascending: true });

  const tickets = (siblings && siblings.length > 0 ? siblings : [{ id: anchor.id, refund_code: anchor.id, total_paid: anchor.total_paid, tier: anchorTier }])
    .map(t => {
      const tRaw = t.tier as TierRow[] | TierRow | null | undefined;
      const tierName = ((Array.isArray(tRaw) ? tRaw[0] : tRaw) ?? anchorTier)?.name || '';
      return { ticketId: t.id, refundCode: t.refund_code, tierName };
    });

  const totalPaid = (siblings || []).reduce((s, t) => s + (t.total_paid ?? 0), 0) || anchor.total_paid;

  await sendTicketEmail({
    to:          anchor.buyer_email,
    buyerName:   anchor.buyer_name || '',
    tickets,
    paystackRef: anchor.paystack_reference,
    eventName:   ev?.event_name || '',
    eventDate:   ev?.date || '',
    eventVenue:  ev?.venue || '',
    eventMode:   ev?.event_mode,
    totalPaid,
    bannerUrl:   ev?.banner_url ?? null,
    eventId:     anchor.event_id,
  });

  return { ok: true };
}
