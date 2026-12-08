import { NextRequest, NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { addressHiddenNow } from '@/lib/addressReveal';
import { getEventsHostedCounts } from '@/lib/server/eventsHosted';
import { isUUID } from '@/lib/slug';
import { ticketUrgency } from '@/lib/ticketUrgency';
import { redactSurpriseNames } from '@/lib/server/lineup';
import { readRefundPolicy } from '@/lib/refundPolicy';
import { publicTierGates } from '@/lib/server/tierAccess';
import { discountedTierIds } from '@/lib/server/discountCodes';
import { isSalesPaused, salesPausedMessage } from '@/lib/salesPause';

type RawTier = { id: string; name: string; price: number; available: number; sold: number ; description?: string | null; requires_code?: boolean | null; allowed_email_domains?: string[] | null };

function computeBadge(tiers: RawTier[]) {
  if (!tiers?.length) return undefined;
  const totalAvailable = tiers.reduce((s, t) => s + t.available, 0);
  const totalSold = tiers.reduce((s, t) => s + t.sold, 0);
  return ticketUrgency(totalAvailable, totalSold);
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    if (!id) {
      return NextResponse.json({ error: 'Event ID is required' }, { status: 400 });
    }

    const db = getServerSupabase();

    // Accepts either the event's UUID (legacy links, internal dashboards) or
    // its slug (canonical public URL). Postgres errors on a non-UUID value
    // passed to a UUID column equality check, so branch instead of blindly
    // querying both.
    let qb = db
      .from('events')
      .select(`
        id, slug, event_name, category, description, date, time, event_mode, venue, address, city, landmark, location_hidden, lga, address_reveal_at,
        status, total_sold, banner_color, banner_url, header_banner_url, accent_color, price_before_fees, buyer_fee_rate, sales_paused_reason, venue_tba, flyer_urls, lineup, allowed_email_domains, verified, refund_policy,
        organizer:users!events_organizer_id_fkey(id, name, tier, verified, member_since, events_hosted, handle, socials, avatar_url, cover_image_url),
        tiers:ticket_tiers(id, name, price, description, available, sold, requires_code, allowed_email_domains)
      `)
      // Tiers the organiser has withdrawn from sale are left off the page.
      .eq('tiers.hidden', false);
    qb = isUUID(id) ? qb.eq('id', id) : qb.eq('slug', id);
    const { data, error } = await qb.maybeSingle();

    if (error) {
      console.error('GET /api/events/[id] Supabase error:', error);
      return NextResponse.json({ error: 'Failed to fetch event' }, { status: 500 });
    }

    if (!data) {
      return NextResponse.json({ error: 'Event not found' }, { status: 404 });
    }

    const tiers = (data.tiers as RawTier[]) ?? [];
    // Hidden addresses release themselves at the organiser's reveal time.
    const locationHidden = addressHiddenNow({ location_hidden: data.location_hidden, address_reveal_at: data.address_reveal_at, date: String(data.date), time: data.time });

    // Supabase's untyped client infers to-one embedded resources loosely; normalize
    // in case it comes back as a single-element array rather than an object.
    const rawOrganizer = data.organizer as unknown;
    const organizer = (Array.isArray(rawOrganizer) ? rawOrganizer[0] : rawOrganizer) as
      ({ id: string; events_hosted: number } & Record<string, unknown>) | null;
    if (organizer) {
      const counts = await getEventsHostedCounts(db, [organizer.id]);
      organizer.events_hosted = counts[organizer.id] ?? 0;
    }

    // Which tiers a discount code (065) covers; the codes stay on the server.
    const discounted = await discountedTierIds(db, data.id, tiers);

    const event = {
      id: data.id,
      slug: data.slug,
      name: data.event_name,
      category: data.category,
      description: data.description,
      date: data.date,
      time: data.time,
      event_mode: data.event_mode ?? 'physical',
      venue: locationHidden ? 'Exact location undisclosed' : data.venue,
      address: locationHidden ? '' : data.address,
      city: data.city,
      landmark: data.landmark ?? null,
      lga: data.lga ?? null,
      addressRevealAt: locationHidden ? (data.address_reveal_at ?? null) : null,
      location_hidden: locationHidden,
      locationHidden: locationHidden,
      status: data.status,
      bannerColor: data.banner_color,
      banner_url: data.banner_url ?? null,
      headerBannerUrl: data.header_banner_url ?? null,
      accentColor: data.accent_color ?? null,
      priceBeforeFees: data.price_before_fees === true,
      buyerFeeRate: data.buyer_fee_rate == null ? null : Number(data.buyer_fee_rate),
      salesPausedMessage: isSalesPaused(data.sales_paused_reason) ? salesPausedMessage(data.sales_paused_reason) : null,
      venueTba: data.venue_tba === true,
      flyerUrls: Array.isArray(data.flyer_urls) && data.flyer_urls.length ? data.flyer_urls : (data.banner_url ? [data.banner_url] : []),
      verified: data.verified === true,
      refundPolicy: readRefundPolicy(data.refund_policy),
      lineup: redactSurpriseNames(data.lineup),
      allowedEmailDomains: data.allowed_email_domains ?? null,
      totalSold: data.total_sold,
      badge: computeBadge(tiers),
      organizer,
      // Gates only (requiresCode / allowedEmailDomains); codes never leave the server.
      tiers: tiers.map(({ requires_code, allowed_email_domains, ...t }) => ({
        ...t, ...publicTierGates({ requires_code, allowed_email_domains }), hasDiscount: discounted.has(t.id),
      })),
    };

    return NextResponse.json(
      { success: true, data: event },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=120' } }
    );
  } catch (err) {
    console.error('GET /api/events/[id] error:', err);
    return NextResponse.json({ error: 'Failed to fetch event' }, { status: 500 });
  }
}
