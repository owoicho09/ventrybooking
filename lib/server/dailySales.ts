import { getServerSupabase } from '@/lib/supabase/server';
import { sendDailySalesEmail, type DailySalesLine } from '@/lib/server/email';
import { notify } from '@/lib/server/notify';
import { PLATFORM_FEE_RATE } from '@/lib/fees';

// Morning sales summary to organisers: how many tickets each of their events
// sold the previous Nigerian calendar day. No sale, no email.
//
// Runs inside the daily reminders cron (08:00 WAT) and can also be called on
// its own through /api/cron/daily-sales (`?date=YYYY-MM-DD` re-sends a missed
// day, `?dryRun=1` previews). Each organiser/day is sent at most once: the
// send is recorded in email_deliveries under a per-organiser, per-day purpose
// key, and a run skips anyone already recorded.

const SEND_SPACING_MS = 550;   // Resend's ~2 req/s default
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Calendar date in Lagos, YYYY-MM-DD. */
function lagosDay(at: Date): string {
  return at.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
}

function shiftDay(day: string, by: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + by);
  return d.toISOString().slice(0, 10);
}

export async function runDailySales(opts: { date?: string | null; dryRun?: boolean; budgetMs?: number } = {}) {
  const started = Date.now();
  const budget = opts.budgetMs ?? 45_000;
  const today = lagosDay(new Date());
  const day = opts.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date) ? opts.date : shiftDay(today, -1);
  // WAT is UTC+1 all year (no daylight saving).
  const from = `${day}T00:00:00+01:00`;
  const to = `${shiftDay(day, 1)}T00:00:00+01:00`;
  const dateLabel = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  const relative = day === shiftDay(today, -1) ? 'yesterday' : day === today ? 'today' : null;

  const db = getServerSupabase();

  // Tickets issued that day and still standing (a ticket refunded since
  // doesn't count as sold). One row is one ticket.
  const { data: tickets, error } = await db
    .from('tickets')
    .select(`
      organizer_id, event_id, tier_id, subtotal, host_fee_rate,
      tier:ticket_tiers!tickets_tier_id_fkey(name, price),
      event:events!tickets_event_id_fkey(event_name)
    `)
    .in('status', ['valid', 'used'])
    .gte('purchased_at', from)
    .lt('purchased_at', to);
  if (error) throw error;

  // organiser → (event|tier) → line
  const byOrg = new Map<string, Map<string, DailySalesLine & { stamped?: number }>>();
  for (const t of (tickets ?? []) as unknown as {
    organizer_id: string; event_id: string; tier_id: string; subtotal: number | null; host_fee_rate: number | null;
    tier: { name: string; price: number } | { name: string; price: number }[] | null;
    event: { event_name: string } | { event_name: string }[] | null;
  }[]) {
    const tier = Array.isArray(t.tier) ? t.tier[0] : t.tier;
    const event = Array.isArray(t.event) ? t.event[0] : t.event;
    const price = Number(t.subtotal ?? tier?.price ?? 0);
    const lines = byOrg.get(t.organizer_id) ?? new Map<string, DailySalesLine & { stamped?: number }>();
    const key = `${t.event_id}|${t.tier_id}`;
    const line = lines.get(key) ?? { eventName: event?.event_name?.trim() || 'Your event', tierName: tier?.name ?? 'Ticket', paid: 0, free: 0, value: 0 };
    if (price > 0) {
      line.paid += 1; line.value += price;
      // Stamped host rate (062); unstamped tickets fall back to the account rate below.
      if (t.host_fee_rate != null) { line.fee = (line.fee ?? 0) + price * Number(t.host_fee_rate); line.stamped = (line.stamped ?? 0) + price; }
    } else { line.free += 1; }
    lines.set(key, line);
    byOrg.set(t.organizer_id, lines);
  }

  if (byOrg.size === 0) return { day, organizers: 0, sent: 0, skipped: 0, failed: 0 };

  const orgIds = [...byOrg.keys()];
  const purposeOf = (id: string) => `daily_sales:${id}:${day}`;
  const [{ data: orgs }, { data: already }] = await Promise.all([
    db.from('users').select('id, name, email, platform_fee_rate').in('id', orgIds),
    db.from('email_deliveries').select('purpose').in('purpose', orgIds.map(purposeOf)),
  ]);
  const sentBefore = new Set((already ?? []).map((r: { purpose: string }) => r.purpose));

  if (opts.dryRun) {
    return {
      day, dryRun: true,
      organizers: ((orgs ?? []) as { id: string; name: string | null; email: string | null }[]).map(o => ({
        id: o.id,
        name: o.name,
        hasEmail: !!o.email,
        alreadySent: sentBefore.has(purposeOf(o.id)),
        lines: [...(byOrg.get(o.id)?.values() ?? [])],
      })),
    };
  }

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  let lastSendAt = 0;
  for (const org of (orgs ?? []) as { id: string; name: string | null; email: string | null; platform_fee_rate: number | null }[]) {
    if (!org.email || sentBefore.has(purposeOf(org.id))) { skipped += 1; continue; }
    if (Date.now() - started > budget) break;
    const wait = SEND_SPACING_MS - (Date.now() - lastSendAt);
    if (wait > 0) await sleep(wait);
    lastSendAt = Date.now();
    try {
      const rate = org.platform_fee_rate ?? PLATFORM_FEE_RATE;
      // Unstamped (pre-062) value pays the account rate.
      for (const l of byOrg.get(org.id)!.values()) {
        if (l.stamped != null || l.fee != null) l.fee = (l.fee ?? 0) + (l.value - (l.stamped ?? 0)) * rate;
        delete l.stamped;
      }
      const lines = [...byOrg.get(org.id)!.values()].sort((a, b) => a.eventName.localeCompare(b.eventName) || (b.paid + b.free) - (a.paid + a.free));
      await sendDailySalesEmail({
        to: org.email,
        organizerName: org.name?.trim() || 'there',
        dayLabel: dateLabel,
        relativeDay: relative,
        lines,
        feeRate: rate,
        purpose: purposeOf(org.id),
      });
      sent += 1;

      const total = lines.reduce((s, l) => s + l.paid + l.free, 0);
      await notify({ type: 'organizer', id: org.id }, {
        notifType: 'purchase',
        title: `${total} ticket${total === 1 ? '' : 's'} sold ${relative ?? `on ${dateLabel}`}`,
        body: `Your sales summary for ${dateLabel} is in your email. Thank you for choosing Ventry.`,
        link: '/organizer/dashboard',
      }).catch(e => console.error('daily-sales: notification failed', org.id, e));
    } catch (e) {
      console.error('daily-sales: send failed', org.id, e);
      failed += 1;
    }
  }

  return { day, organizers: byOrg.size, sent, skipped, failed };
}
