import { NextRequest, NextResponse } from 'next/server';
import { goLiveProblem, isScheduled, fmtGoLive } from '@/lib/goLive';
import { getAuthUser } from '@/lib/server/auth';
import { getServerSupabase } from '@/lib/supabase/server';
import { v4 as uuidv4 } from 'uuid';
import { notify } from '@/lib/server/notify';
import { sendAdminNewEventEmail, sendEventSubmittedEmail } from '@/lib/server/email';
import { generateEventSlug } from '@/lib/server/slug';
import { isValidAccentColor } from '@/lib/accentColors';
import { PLATFORM_FEE_RATE } from '@/lib/fees';
import { normalizeLineup } from '@/lib/server/lineup';
import { normalizeEmailDomains } from '@/lib/server/domainRestriction';
import { parseTierGates, type ParsedTierGates } from '@/lib/server/tierGatesInput';
import { parseRefundPolicy } from '@/lib/refundPolicy';
import { revealTimeProblem } from '@/lib/addressReveal';
import { TIER_DESCRIPTION_MAX } from '@/lib/tiers';
import { VENUE_TBA_LABEL, venueTbaProblem } from '@/lib/venueTba';
import { DEFAULT_FEE_SPLIT, FEE_SPLIT_ENABLED, feeRatesFor, isFeeSplit } from '@/lib/feeSplit';

export async function GET(req: NextRequest) {
  try {
    const user = await getAuthUser();
    if (!user || user.role !== 'organizer') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const db = getServerSupabase();
    const { searchParams } = req.nextUrl;
    const status = searchParams.get('status');

    const { data: org } = await db.from('users').select('platform_fee_rate').eq('id', user.sub).maybeSingle();

    let qb = db
      .from('events')
      .select(`
        id, name:event_name, category, date, time, event_mode, venue, city, status, total_sold, banner_color, goes_live_at, host_fee_rate,
        tiers:ticket_tiers(id, name, price, description, available, sold, discount_total)
      `)
      .eq('organizer_id', user.sub)
      .order('date', { ascending: false });

    if (status) qb = qb.eq('status', status);

    const { data, error } = await qb;
    if (error) return NextResponse.json({ error: 'Failed to fetch events' }, { status: 500 });

    // Compute totalSold from ticket_tiers.sold (the live counter kept by
    // increment_tier_sold) rather than relying on events.total_sold directly.
    // This also fixes the snake_case → camelCase mismatch the dashboard expects.
    type RawTier = { id: string; name: string; price: number; available: number; sold: number };
    const mapped = (data || []).map(ev => ({
      ...ev,
      totalSold: ((ev.tiers as RawTier[]) ?? []).reduce((sum, t) => sum + (t.sold ?? 0), 0),
    }));

    return NextResponse.json(
      { success: true, data: mapped, platformFeeRate: org?.platform_fee_rate ?? PLATFORM_FEE_RATE },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    console.error('GET /api/organizer/events error', err);
    return NextResponse.json({ error: 'Failed to fetch events' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const user = await getAuthUser();
  if (!user || user.role !== 'organizer') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const db = getServerSupabase();
    const organizerId = user.sub;

    // Verify KYC approved
    // Listing needs a confirmed email. Identity verification is separate: an
    // unverified organiser can sell, with settlement capped (Organiser Terms 3.7).
    const { data: org, error: orgError } = await db.from('users').select('email_verified, name, email').eq('id', organizerId).maybeSingle();
    if (orgError) {
      console.error('POST /api/organizer/events kyc check db error:', orgError.message);
      return NextResponse.json({ error: orgError.message }, { status: 500 });
    }
    if (!org || !org.email_verified) {
      return NextResponse.json({ error: 'Confirm your email address before creating events' }, { status: 403 });
    }

    const formData = await req.formData();
    const name = formData.get('name') as string;
    const category = formData.get('category') as string;
    const description = formData.get('description') as string;
    const date = formData.get('date') as string;
    const time = formData.get('time') as string;
    const eventMode = (formData.get('eventMode') as string) === 'online' ? 'online' : 'physical';
    // Venue to be announced (061): city + LGA now, venue later.
    const venueTba = (formData.get('eventMode') as string) !== 'online' && formData.get('venueTba') === 'true';
    const venue = venueTba ? VENUE_TBA_LABEL : ((formData.get('venue') as string) || '').trim();
    const address = venueTba ? '' : ((formData.get('address') as string) || '').trim();
    const city = String(formData.get('city') ?? '').trim();
    const landmark = venueTba ? '' : (formData.get('landmark') as string);
    const locationHidden = !venueTba && formData.get('locationHidden') === 'true';
    const meetingLink = (formData.get('meetingLink') as string) || '';
    const meetingPasscode = (formData.get('meetingPasscode') as string) || '';
    const venueContactName = String(formData.get('venueContactName') ?? '').trim().slice(0, 120) || null;
    const venueContactPhone = String(formData.get('venueContactPhone') ?? '').trim().slice(0, 40) || null;
    const tiersJson = formData.get('tiers') as string;
    const bannerFile = formData.get('banner') as File | null;
    const headerBannerFile = formData.get('headerBanner') as File | null;
    const venueProofFile = formData.get('venueProof') as File | null;
    const accentColorRaw = formData.get('accentColor') as string | null;
    const accentColor = isValidAccentColor(accentColorRaw) ? accentColorRaw : null;
    const lineupJson = formData.get('lineup') as string | null;
    const lineup = lineupJson ? JSON.parse(lineupJson) : [];
    const allowedDomainsJson = formData.get('allowedEmailDomains') as string | null;
    const allowedEmailDomains = normalizeEmailDomains(allowedDomainsJson ? JSON.parse(allowedDomainsJson) : []);

    if (!name || !category || !description || !date || !time) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }

    // Organiser Terms 4.4 and 4.8: a refund policy and an accuracy
    // confirmation are both required before an event can go live.
    let refundPolicyRaw: unknown = null;
    try { refundPolicyRaw = JSON.parse((formData.get('refundPolicy') as string) || 'null'); } catch { /* invalid JSON */ }
    const refundPolicy = parseRefundPolicy(refundPolicyRaw);
    if (!refundPolicy.ok) {
      return NextResponse.json({ error: refundPolicy.error }, { status: 400 });
    }
    if (formData.get('confirmAccurate') !== 'true') {
      return NextResponse.json({ error: 'Confirm that your event information is accurate' }, { status: 400 });
    }
    if (eventMode === 'physical' && !city) {
      return NextResponse.json({ error: 'Enter the city. It is always shown, even before the venue is announced.' }, { status: 400 });
    }
    if (eventMode === 'physical' && venueTba) {
      const problem = venueTbaProblem(date, time);
      if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    } else if (eventMode === 'physical' && (!venue || !address)) {
      return NextResponse.json({ error: 'Venue name and address are required' }, { status: 400 });
    }
    // Organiser Terms 4.9: the LGA is always shown; a hidden address needs a
    // reveal time no later than 24 hours before doors.
    const lga = String(formData.get('lga') ?? '').trim().slice(0, 80);
    const addressRevealAt = String(formData.get('addressRevealAt') ?? '') || null;
    if (eventMode === 'physical' && !lga) {
      return NextResponse.json({ error: 'Enter the local government area (LGA)' }, { status: 400 });
    }
    if (eventMode === 'physical' && locationHidden) {
      const problem = revealTimeProblem(addressRevealAt, date, time);
      if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    }
    if (eventMode === 'online' && !meetingLink) {
      return NextResponse.json({ error: 'Meeting link is required for online events' }, { status: 400 });
    }
    // Scheduled go-live: a time that has already passed just means "live now".
    const goesLiveRaw = String(formData.get('goesLiveAt') ?? '') || null;
    const goLiveErr = goLiveProblem(goesLiveRaw, date, time);
    if (goLiveErr) return NextResponse.json({ error: goLiveErr }, { status: 400 });
    const goesLiveAt = isScheduled(goesLiveRaw) ? new Date(goesLiveRaw as string).toISOString() : null;

    // Fee split (062): who pays Ventry's 5%. Rates are stored on the event,
    // with every option totalling exactly 5% (account rates don't apply).
    const feeSplitRaw = (FEE_SPLIT_ENABLED && String(formData.get('feeSplit') ?? '')) || DEFAULT_FEE_SPLIT;
    if (!isFeeSplit(feeSplitRaw)) return NextResponse.json({ error: 'Choose who pays the Ventry fee' }, { status: 400 });
    const { data: orgRate } = await db.from('users').select('platform_fee_rate').eq('id', organizerId).maybeSingle();
    const feeRates = feeRatesFor(feeSplitRaw, orgRate?.platform_fee_rate == null ? null : Number(orgRate.platform_fee_rate));

    const FILE_LABELS: Record<string, string> = { 'venue-proofs': 'Venue proof', banners: 'Banner image', lineup: 'Lineup photo' };
    async function uploadEventFile(file: File, folder: string, maxMb: number) {
      if (file.size > maxMb * 1024 * 1024) {
        throw new Error(`${FILE_LABELS[folder] ?? 'File'} must be under ${maxMb}MB`);
      }
      const ext = file.name.split('.').pop() || 'bin';
      const path = `${folder}/${organizerId}/${uuidv4()}.${ext}`;
      const arrayBuffer = await file.arrayBuffer();
      const { error: uploadError } = await db.storage
        .from('event-assets')
        .upload(path, arrayBuffer, { contentType: file.type || 'application/octet-stream' });
      if (uploadError) {
        throw uploadError;
      }
      const { data: urlData } = db.storage.from('event-assets').getPublicUrl(path);
      return urlData.publicUrl;
    }

    let bannerUrl: string | null = null;
    if (bannerFile && bannerFile.size > 0) {
      bannerUrl = await uploadEventFile(bannerFile, 'banners', 5);
    }
    // Extra flyers (061): `flyer2`, `flyer3`, in the order the organiser chose.
    const flyerUrls: string[] = bannerUrl ? [bannerUrl] : [];
    for (const key of ['flyer2', 'flyer3']) {
      const f = formData.get(key) as File | null;
      if (f && f.size > 0 && flyerUrls.length < 3) {
        if (!f.type.startsWith('image/')) return NextResponse.json({ error: 'Flyers must be images' }, { status: 400 });
        flyerUrls.push(await uploadEventFile(f, 'banners', 5));
      }
    }

    let headerBannerUrl: string | null = null;
    if (headerBannerFile && headerBannerFile.size > 0) {
      if (headerBannerFile.size > 8 * 1024 * 1024) {
        return NextResponse.json({ error: 'Header banner image must be under 8MB' }, { status: 400 });
      }
      // Lazy-imported: this pulls in `sharp`, a native module. Importing it at
      // module scope would crash every request to this file (GET included)
      // the moment sharp's binary fails to load on the server, as happened in
      // production on 2026-09-12 — it took down the organizer events list for
      // every organizer, not just header-banner uploads.
      const { compressToWebp } = await import('@/lib/server/imageCompress');
      const webp = await compressToWebp(await headerBannerFile.arrayBuffer(), { maxWidth: 2160, maxHeight: 1080 });
      const path = `header-banners/${organizerId}/${uuidv4()}.webp`;
      const { error: uploadError } = await db.storage
        .from('event-assets')
        .upload(path, webp, { contentType: 'image/webp' });
      if (uploadError) throw uploadError;
      headerBannerUrl = db.storage.from('event-assets').getPublicUrl(path).data.publicUrl;
    }

    let venueProofUrl: string | null = null;
    if (venueProofFile && venueProofFile.size > 0) {
      venueProofUrl = await uploadEventFile(venueProofFile, 'venue-proofs', 10);
    }

    // Lineup photos arrive as separate `lineupPhoto{index}` files (the lineup
    // array itself can't carry File objects through JSON), matched back up
    // by position before validation/normalization.
    for (let i = 0; i < lineup.length; i++) {
      const photoFile = formData.get(`lineupPhoto${i}`) as File | null;
      if (photoFile && photoFile.size > 0) {
        lineup[i].photoUrl = await uploadEventFile(photoFile, 'lineup', 5);
      }
    }

    let normalizedLineup;
    try {
      normalizedLineup = normalizeLineup(lineup);
    } catch (err) {
      return NextResponse.json({ error: (err as Error).message }, { status: 400 });
    }

    const tiers = tiersJson ? JSON.parse(tiersJson) : [];

    // Tier gates (054) are validated before anything is written, so a bad
    // code can't leave a half-created event behind.
    const tierGates: ParsedTierGates[] = [];
    {
      const seen = new Set<string>();
      for (const t of tiers as { name?: string }[]) {
        const parsed = parseTierGates(t, String(t.name ?? 'this tier'));
        if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
        for (const c of parsed.value.codes) {
          if (seen.has(c)) return NextResponse.json({ error: `The code ${c} is used on two tiers. Each code can unlock only one tier.` }, { status: 400 });
          seen.add(c);
        }
        tierGates.push(parsed.value);
      }
    }

    const slug = await generateEventSlug(db, name);

    const { data: eventData, error: insertError } = await db.from('events').insert({
      event_name: name,
      slug,
      category,
      description,
      date,
      time,
      event_mode: eventMode,
      venue,
      address,
      city: city || '',
      landmark: landmark || null,
      location_hidden: locationHidden,
      venue_tba: venueTba,
      // With fee splits switched off, leave all three NULL: the event behaves
      // exactly as events did before 062.
      ...(FEE_SPLIT_ENABLED ? { fee_split: feeSplitRaw, buyer_fee_rate: feeRates.buyer, host_fee_rate: feeRates.host } : {}),
      lga: eventMode === 'physical' ? lga : null,
      address_reveal_at: eventMode === 'physical' && locationHidden ? addressRevealAt : null,
      meeting_link: eventMode === 'online' ? meetingLink : null,
      meeting_passcode: eventMode === 'online' && meetingPasscode ? meetingPasscode : null,
      organizer_id: organizerId,
      // Every new event waits for an admin to review it (053). Approval makes
      // it public, or, for a scheduled event, public at goes_live_at. The
      // approve route / go-live cron set live_notified_at when it is announced.
      status: 'under_review',
      submitted_at: new Date().toISOString(),
      goes_live_at: goesLiveAt,
      live_notified_at: null,
      total_sold: 0,
      banner_url: flyerUrls[0] ?? null,
      flyer_urls: flyerUrls.length ? flyerUrls : null,
      header_banner_url: headerBannerUrl,
      venue_proof_url: venueProofUrl,
      venue_contact_name: eventMode === 'physical' ? venueContactName : null,
      venue_contact_phone: eventMode === 'physical' ? venueContactPhone : null,
      banner_color: 'from-purple-900 to-indigo-900',
      accent_color: accentColor,
      refund_policy: refundPolicy.value,
      refund_policy_set_at: new Date().toISOString(),
      lineup: normalizedLineup,
      allowed_email_domains: allowedEmailDomains.length > 0 ? allowedEmailDomains : null,
      created_at: new Date().toISOString(),
    }).select('id').single();

    if (insertError) throw insertError;

    const eventId = eventData.id;

    // Insert ticket tiers. One at a time so each gated tier's codes can be
    // attached to its own id (an event has a handful of tiers at most).
    // If any of it fails, the half-made event is removed (tiers and codes
    // cascade with it), so the organiser can simply try again without ending
    // up with a duplicate. Nothing can have sold yet: it's still under review.
    try {
      for (let i = 0; i < tiers.length; i++) {
        const t = tiers[i] as { name: string; price: string; quantity: string; description?: string | null };
        const gates = tierGates[i];
        const { data: tierRow, error: tierErr } = await db.from('ticket_tiers').insert({
          event_id: eventId,
          name: t.name,
          price: Number(t.price),
          description: t.description ? String(t.description).trim().slice(0, TIER_DESCRIPTION_MAX) : null,
          available: Number(t.quantity),
          sold: 0,
          requires_code: gates.requiresCode,
          allowed_email_domains: gates.allowedEmailDomains.length ? gates.allowedEmailDomains : null,
        }).select('id').single();
        if (tierErr) throw tierErr;
        if (gates.codes.length) {
          const { error: codeErr } = await db.from('tier_access_codes').insert(
            gates.codes.map(code => ({ event_id: eventId, tier_id: tierRow.id, code })),
          );
          if (codeErr) throw codeErr;
        }
      }
    } catch (tierFailure) {
      console.error('POST /api/organizer/events: tier save failed, removing the half-created event', { eventId, tierFailure });
      const { error: cleanupErr } = await db.from('events').delete().eq('id', eventId).eq('status', 'under_review');
      if (cleanupErr) console.error('POST /api/organizer/events: cleanup failed', { eventId, cleanupErr });
      return NextResponse.json({ error: 'We couldn’t save your ticket tiers, so the event wasn’t created. Please try again.' }, { status: 500 });
    }

    notify(
      { type: 'admin' },
      {
        notifType: 'event',
        title: 'New Event to Review',
        body: goesLiveAt
          ? `"${name}" is waiting for review (scheduled to go live ${fmtGoLive(goesLiveAt)}).`
          : `"${name}" is waiting for review.`,
        link: '/admin/events',
      },
      { emailChannel: 'dedicated' }, // sendAdminNewEventEmail below covers this
    ).catch(console.error);

    sendEventSubmittedEmail({ to: org.email, organizerName: org.name || 'there', eventName: name, eventId })
      .catch(err => console.error('POST /api/organizer/events: submitted email error', err));

    sendAdminNewEventEmail({
      eventName:     name,
      organizerName: org.name || 'An organiser',
      eventDate:     date,
      city:          eventMode === 'online' ? 'Online' : (city || 'Not specified'),
      eventId,
    }).catch(err => console.error('POST /api/organizer/events: admin email error', err));

    return NextResponse.json({ success: true, data: { eventId, goesLiveAt } }, { status: 201 });
  } catch (err) {
    console.error('POST /api/organizer/events error', err);
    return NextResponse.json({ error: 'Failed to create event' }, { status: 500 });
  }
}
