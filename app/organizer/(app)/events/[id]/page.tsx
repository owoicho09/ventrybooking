'use client';

import { useState, useEffect, useRef } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  ArrowLeft, Download, Plus, Pencil, Check, X,
  AlertTriangle, Ticket, Copy, Eye, EyeOff, Users, Upload, Clock, RotateCcw, KeyRound, Mail, Trash2,
} from 'lucide-react';

const EVENT_TYPES = ['Concert', 'Party', 'Festival', 'Sports', 'Theater', 'Conference', 'Other'].map(v => ({ value: v, label: v }));
import { TierAccessPanel } from '@/components/organizer/TierAccessPanel';
import { MonitorLinksPanel } from '@/components/organizer/MonitorLinksPanel';
import { DiscountCodesPanel } from '@/components/organizer/DiscountCodesPanel';
import { TierGateFields, EMPTY_GATES, gatesPayload, gatesDraftProblem, domainConflict, DomainConflictWarning, type TierGateDraft } from '@/components/organizer/TierGateFields';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Input, Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { useToast } from '@/components/ui/Toast';
import { formatNGN, formatShortDate } from '@/lib/utils';
import { PLATFORM_FEE_RATE } from '@/lib/fees';
import { ACCENT_COLOR_PRESETS } from '@/lib/accentColors';
import { RefundPolicyFields, type RefundPolicyDraft } from '@/components/organizer/RefundPolicyFields';
import { parseRefundPolicy, type RefundPolicyAnswers } from '@/lib/refundPolicy';
import { EventPreview } from '@/components/events/EventPreview';
import type { DetailEvent } from '@/components/events/EventDetailContent';
import type { EventCategory } from '@/types';
import { BannerCropInput } from '@/components/organizer/BannerCropInput';
import { FlyersField } from '@/components/organizer/FlyersField';
import { FeeSplitField } from '@/components/organizer/FeeSplitField';
import { DEFAULT_FEE_SPLIT, FEE_SPLIT_ENABLED, isFeeSplit, type FeeSplit } from '@/lib/feeSplit';
import { EventQRCode } from '@/components/organizer/EventQRCode';
import { GoLiveField } from '@/components/organizer/GoLiveField';
import { VENUE_DEADLINE_DAYS, fmtVenueDeadline } from '@/lib/venueTba';
import { isScheduled, isInactive, INACTIVE_GO_LIVE, fmtGoLive, toLagosInput, fromLagosInput } from '@/lib/goLive';

interface Tier { id: string; name: string; price: number; available: number; sold: number; discount_total?: number | null; description?: string | null; requires_code?: boolean | null; allowed_email_domains?: string[] | null; }
interface Affiliate { id: string; name: string; code: string; link: string; clicks: number; buys: number; }
type LineupLiability = 'headliner' | 'guest' | 'surprise';
interface LineupAct { name: string; role: string; liability?: LineupLiability; photoUrl?: string | null; }

const LIABILITY_OPTIONS = [
  { value: 'guest', label: 'Guest Artist / Special Guest / Speaker' },
  { value: 'headliner', label: 'Headliner' },
  { value: 'surprise', label: 'Surprise Guest' },
];

const LIABILITY_HINT: Record<LineupLiability, string> = {
  headliner: "This is the single billed act the ticket is sold on — it carries refund liability if they don't perform. Only one allowed per event.",
  guest: 'Listed and promoted alongside the headliner — no refund exposure if they drop out.',
  surprise: "Listed on the page, but their name is never shown to buyers — you can still enter it here for your own record.",
};
interface OrgEvent {
  id: string; slug: string; event_name: string; category: string; description: string;
  date: string; time: string; event_mode: 'physical' | 'online'; venue: string; address: string; city: string;
  landmark: string | null; location_hidden: boolean;
  meeting_link: string | null; meeting_passcode: string | null;
  status: string; total_sold: number; banner_url: string | null; header_banner_url: string | null; banner_color: string;
  accent_color: string | null; lineup: LineupAct[]; allowed_email_domains: string[] | null;
  price_before_fees?: boolean;
  fee_split?: string | null;
  buyer_fee_rate?: number | null;
  host_fee_rate?: number | null;
  sales_paused_reason?: string | null;
  cancel_requested_at?: string | null;
  cancel_request_reason?: string | null;
  venue_tba?: boolean;
  flyer_urls?: string[] | null;
  refund_policy: RefundPolicyAnswers | null; refund_policy_set_at: string | null;
  verified: boolean; venue_proof_url: string | null; venue_contact_name: string | null; venue_contact_phone: string | null;
  lga: string | null; address_reveal_at: string | null; goes_live_at: string | null;
  submitted_at: string | null; rejection_reason: string | null;
  organizer_id: string; tiers: Tier[];
}

function TierProgress({ tier }: { tier: Tier }) {
  const pct      = tier.available > 0 ? Math.round((tier.sold / tier.available) * 100) : 0;
  const remaining = tier.available - tier.sold;
  const isSoldOut  = remaining <= 0;
  const isLowStock = !isSoldOut && remaining <= Math.max(5, Math.ceil(tier.available * 0.1));

  return (
    <div className="rounded-lg border p-4" style={{ borderColor: 'var(--color-border)', backgroundColor: 'var(--color-surface-2)' }}>
      <div className="flex items-center justify-between mb-2">
        <div>
          <span className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>{tier.name}</span>
          <span className="ml-2 text-xs" style={{ color: 'var(--color-text-dim)' }}>
            {tier.price === 0 ? 'Free' : formatNGN(tier.price)}
          </span>
          {tier.requires_code && (
            <span className="ml-2 inline-flex items-center gap-1 text-xs rounded px-1.5 py-0.5" style={{ backgroundColor: 'rgba(168,85,247,.12)', color: 'var(--color-purple-light)' }}>
              <KeyRound size={11} />Promo code
            </span>
          )}
          {!!tier.allowed_email_domains?.length && (
            <span className="ml-2 inline-flex items-center gap-1 text-xs rounded px-1.5 py-0.5" style={{ backgroundColor: 'rgba(168,85,247,.12)', color: 'var(--color-purple-light)' }}
              title={tier.allowed_email_domains.map(d => `@${d}`).join(', ')}>
              <Mail size={11} />{tier.allowed_email_domains.length === 1 ? `@${tier.allowed_email_domains[0]} only` : `${tier.allowed_email_domains.length} email domains`}
            </span>
          )}
        </div>
        {isSoldOut
          ? <Badge variant="gray">Sold Out</Badge>
          : isLowStock
          ? <Badge variant="amber">Low Stock</Badge>
          : null}
      </div>
      <div className="h-2 rounded-full overflow-hidden mb-1" style={{ backgroundColor: 'var(--color-border)' }}>
        <div
          className="h-full rounded-full transition-all"
          style={{
            width: `${pct}%`,
            backgroundColor: isSoldOut ? 'var(--color-text-dim)' : isLowStock ? 'var(--color-amber)' : 'var(--color-purple)',
          }}
        />
      </div>
      <p className="text-xs" style={{ color: 'var(--color-text-dim)' }}>
        {tier.sold} / {tier.available} sold{!isSoldOut && ` — ${remaining} remaining`}
      </p>
    </div>
  );
}

function EditTierRow({
  tier, onSave, onCancel,
}: { tier: Tier; onSave: (updates: { name?: string; price?: number; available?: number; description?: string | null }) => Promise<void>; onCancel: () => void; }) {
  const [name, setName]           = useState(tier.name);
  const [price, setPrice]         = useState(String(tier.price));
  const [available, setAvailable] = useState(String(tier.available));
  const [description, setDescription] = useState(tier.description ?? '');
  const [saving, setSaving]       = useState(false);

  const handleSave = async () => {
    setSaving(true);
    await onSave({
      ...(tier.sold === 0 && name.trim() !== tier.name ? { name: name.trim() } : {}),
      price:     Number(price),
      available: Number(available),
      description,
    });
    setSaving(false);
  };

  return (
    <div className="rounded-lg border p-4 flex flex-col gap-3" style={{ borderColor: 'var(--color-purple)', backgroundColor: 'var(--color-purple-dim)' }}>
      {tier.sold === 0 ? (
        <Input label="Tier name" value={name} onChange={e => setName(e.target.value)} maxLength={80} />
      ) : (
        <div>
          <p className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>{tier.name}</p>
          <p className="text-xs" style={{ color: 'var(--color-text-dim)' }}>The name is locked once tickets in this tier have sold.</p>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Input
          label="Price (NGN, 0 = Free)"
          type="number"
          value={price}
          onChange={e => setPrice(e.target.value)}
          min="0"
        />
        <Input
          label={`Quantity (min ${tier.sold})`}
          type="number"
          value={available}
          onChange={e => setAvailable(e.target.value)}
          min={String(tier.sold)}
        />
      </div>
      <Textarea
        label="Tier description"
        value={description}
        onChange={e => setDescription(e.target.value)}
        placeholder="What does this ticket include?"
        rows={3}
      />
      <div className="flex gap-2">
        <Button size="sm" disabled={saving} onClick={handleSave}><Check size={13} />Save</Button>
        <Button size="sm" variant="outline" disabled={saving} onClick={onCancel}><X size={13} />Cancel</Button>
      </div>
    </div>
  );
}

export default function OrganizerEventDetailPage() {
  const { id }     = useParams<{ id: string }>();
  const router     = useRouter();
  const { toast }  = useToast();

  const [event, setEvent]         = useState<OrgEvent | null>(null);
  const [loading, setLoading]     = useState(true);
  const [editingInfo, setEditingInfo] = useState(false);
  const [description, setDescription] = useState('');
  const [eventName, setEventName] = useState('');
  const [category, setCategory] = useState('Concert');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [venue, setVenue] = useState('');
  const [address, setAddress]     = useState('');
  const [city, setCity] = useState('');
  const [landmark, setLandmark] = useState('');
  const [lga, setLga] = useState('');
  const [revealAt, setRevealAt] = useState('');
  const [locationHidden, setLocationHidden] = useState(false);
  const [meetingLink, setMeetingLink] = useState('');
  const [meetingPasscode, setMeetingPasscode] = useState('');
  const [savingInfo, setSavingInfo] = useState(false);
  const [goLiveScheduled, setGoLiveScheduled] = useState(false);
  const [goLiveAt, setGoLiveAt] = useState('');
  const [goLiveInactive, setGoLiveInactive] = useState(false);
  const [savingGoLive, setSavingGoLive] = useState(false);
  const [resubmitting, setResubmitting] = useState(false);
  const [feeSaving, setFeeSaving] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelBusy, setCancelBusy] = useState(false);
  const [editingTierId, setEditingTierId] = useState<string | null>(null);
  const [addingTier, setAddingTier] = useState(false);
  const [newTierName, setNewTierName] = useState('');
  const [newTierPrice, setNewTierPrice] = useState('');
  const [newTierQty, setNewTierQty]   = useState('');
  const [newTierDesc, setNewTierDesc] = useState('');
  const [newTierGates, setNewTierGates] = useState<TierGateDraft>(EMPTY_GATES);
  const [accessTierId, setAccessTierId] = useState<string | null>(null);
  const [addingLoading, setAddingLoading] = useState(false);
  const [downloadLoading, setDownloadLoading] = useState(false);
  const [affiliates, setAffiliates] = useState<Affiliate[]>([]);
  const [newAffiliateName, setNewAffiliateName] = useState('');
  const [addingAffiliate, setAddingAffiliate] = useState(false);
  const [accentColor, setAccentColor] = useState<string | null>(null);
  const [lineup, setLineup] = useState<LineupAct[]>([]);
  const [restrictedDomainsInput, setRestrictedDomainsInput] = useState('');
  const [savingBranding, setSavingBranding] = useState(false);
  const [platformFeeRate, setPlatformFeeRate] = useState(PLATFORM_FEE_RATE);
  const [policyDraft, setPolicyDraft] = useState<RefundPolicyDraft>({});
  const [policyConfirmed, setPolicyConfirmed] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [contactName, setContactName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [savingContact, setSavingContact] = useState(false);
  const [uploadingProof, setUploadingProof] = useState(false);

  const uploadVenueProof = async (file: File) => {
    setUploadingProof(true);
    try {
      const fd = new FormData();
      fd.append('venueProof', file);
      const res = await fetch(`/api/organizer/events/${id}/venue-proof`, { method: 'POST', body: fd });
      const data = await res.json().catch(() => null);
      if (!res.ok) { toast(data?.error || 'Upload failed', 'error'); return; }
      toast('Venue proof uploaded. Ventry will check it and call the venue.', 'success');
      load();
    } finally {
      setUploadingProof(false);
    }
  };
  const [displayName, setDisplayName] = useState('');
  const [accountEmail, setAccountEmail] = useState('');
  const [me, setMe] = useState<{ id?: string; name?: string; verified?: boolean; handle?: string | null; avatar_url?: string | null; member_since?: string; socials?: Record<string, string> } | null>(null);
  const [previewing, setPreviewing] = useState(false);

  useEffect(() => {
    fetch('/api/organizer/me')
      .then(r => r.json())
      .then(d => { setDisplayName(d?.data?.name ?? ''); setAccountEmail(d?.data?.email ?? ''); setMe(d?.data ?? null); })
      .catch(() => {});
  }, []);

  const load = () => {
    setLoading(true);
    fetch(`/api/organizer/events/${id}`)
      .then(r => r.json())
      .then(d => {
        if (d.success) {
          setEvent(d.data);
          if (typeof d.platformFeeRate === 'number') setPlatformFeeRate(d.platformFeeRate);
          setDescription(d.data.description);
          setEventName(d.data.event_name ?? '');
          setCategory(d.data.category ?? 'Concert');
          setDate(d.data.date);
          setTime(d.data.time);
          // Venue to be announced (061): start with empty fields to fill in.
          setVenue(d.data.venue_tba ? '' : d.data.venue);
          setAddress(d.data.venue_tba ? '' : d.data.address);
          setCity(d.data.city);
          setLandmark(d.data.landmark ?? '');
          setLga(d.data.lga ?? '');
          setRevealAt(((iso: string | null) => (iso ? new Date(new Date(iso).getTime() + 60 * 60 * 1000).toISOString().slice(0, 16) : ''))(d.data.address_reveal_at ?? null));
          setLocationHidden(Boolean(d.data.location_hidden));
          setGoLiveInactive(isInactive(d.data.goes_live_at));
          setGoLiveScheduled(isScheduled(d.data.goes_live_at) && !isInactive(d.data.goes_live_at));
          setGoLiveAt(isScheduled(d.data.goes_live_at) ? toLagosInput(d.data.goes_live_at) : '');
          setMeetingLink(d.data.meeting_link ?? '');
          setMeetingPasscode(d.data.meeting_passcode ?? '');
          setAccentColor(d.data.accent_color ?? null);
          setLineup(d.data.lineup ?? []);
          setRestrictedDomainsInput((d.data.allowed_email_domains ?? []).join(', '));
          const rp = d.data.refund_policy as RefundPolicyAnswers | null;
          setPolicyDraft(rp
            ? { cancelDays: String(rp.cancelDays), postponement: rp.postponement, venueChange: rp.venueChange, guestNoShow: rp.guestNoShow, contactEmail: rp.contactEmail }
            : {});
          setPolicyConfirmed(false);
          setContactName(d.data.venue_contact_name ?? '');
          setContactPhone(d.data.venue_contact_phone ?? '');
        } else {
          toast(d.error || 'Event not found', 'error');
          router.push('/organizer/events');
        }
      })
      .catch(() => toast('Failed to load event', 'error'))
      .finally(() => setLoading(false));
  };

  const loadAffiliates = () => {
    fetch(`/api/organizer/events/${id}/affiliates`)
      .then(r => r.json())
      .then(d => { if (d.success) setAffiliates(d.data); })
      .catch(() => {});
  };

  useEffect(() => { if (id) { load(); loadAffiliates(); } }, [id]);

  const handleSaveInfo = async () => {
    const unsold = !!event && event.tiers.every(t => t.sold === 0);
    if (unsold && !eventName.trim()) { toast('Your event needs a name', 'error'); return; }
    setSavingInfo(true);
    try {
      // Name and type stay editable until the first ticket sells; the link
      // (slug) never changes, so shared links and flyers keep working.
      const identity = unsold
        ? { event_name: eventName.trim(), ...(category !== event?.category ? { category } : {}) }
        : {};
      const res = await fetch(`/api/organizer/events/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          event?.event_mode === 'online'
            ? { ...identity, description, date, time, meeting_link: meetingLink, meeting_passcode: meetingPasscode }
            : { ...identity, description, date, time, venue, address, city, landmark, lga, location_hidden: locationHidden, address_reveal_at: locationHidden ? ((v: string) => (v ? new Date(`${v}:00+01:00`).toISOString() : null))(revealAt) : null },
        ),
      });
      const data = await res.json();
      if (!res.ok) { toast(data.error || 'Update failed', 'error'); return; }
      if (data.data?.pendingApproval) {
        toast('This event has used its 2 included changes — the venue/date change was submitted to Ventry for approval and has not been applied yet.', 'success');
      } else {
        const announced = !!event?.venue_tba && venue.trim().length > 0;
        const venueOrDateChanged = hasSales && (
          date !== event?.date || (event?.event_mode !== 'online' && (
            event?.venue_tba ? city !== event?.city : (venue !== event?.venue || address !== event?.address || city !== event?.city)))
        );
        toast(
          announced ? (hasSales ? 'Venue announced. Everyone with a ticket is being emailed it.' : 'Venue added')
            : venueOrDateChanged ? 'Event updated — buyers are being notified with a refund option' : 'Event updated',
          'success',
        );
      }
      setEditingInfo(false);
      load();
    } finally {
      setSavingInfo(false);
    }
  };

  const handleSaveGoLive = async () => {
    if (!goLiveInactive && goLiveScheduled && !goLiveAt) { toast('Choose when your tickets go on sale', 'error'); return; }
    // "Now" when nothing is scheduled is already the current state.
    if (!goLiveInactive && !goLiveScheduled && !isScheduled(event?.goes_live_at)) { toast('Saved', 'success'); return; }
    if (goLiveInactive && isInactive(event?.goes_live_at)) { toast('Saved', 'success'); return; }
    setSavingGoLive(true);
    try {
      const goesLiveAt = goLiveInactive ? INACTIVE_GO_LIVE : goLiveScheduled ? fromLagosInput(goLiveAt) : null;
      const res = await fetch(`/api/organizer/events/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goes_live_at: goesLiveAt }),
      });
      const data = await res.json();
      if (!res.ok) { toast(data.error || 'Update failed', 'error'); return; }
      const approved = event?.status === 'approved';
      toast(goLiveInactive
        ? (approved ? 'Your event is now inactive: hidden, with no tickets on sale.' : 'Saved: your event will stay inactive after approval until you make it active.')
        : goesLiveAt && isScheduled(goesLiveAt)
        ? (approved ? `Scheduled: your event goes live ${fmtGoLive(goesLiveAt)}` : `Saved: tickets go on sale ${fmtGoLive(goesLiveAt)} if your event is approved by then`)
        : (approved ? 'Your event is live! Tickets are on sale now.' : 'Saved: tickets go on sale as soon as your event is approved'), 'success');
      load();
    } finally {
      setSavingGoLive(false);
    }
  };

  // Events with sales can't be deleted; the organiser asks Ventry to cancel (061).
  const handleCancelRequest = async () => {
    setCancelBusy(true);
    try {
      const res = await fetch(`/api/organizer/events/${id}/cancel-request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: cancelReason }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast(data.error || 'Could not send your request', 'error'); return; }
      toast('Request sent. Ticket sales are paused while Ventry reviews it.', 'success');
      setCancelOpen(false);
      setCancelReason('');
      load();
    } finally {
      setCancelBusy(false);
    }
  };
  const handleWithdrawCancel = async () => {
    setCancelBusy(true);
    try {
      const res = await fetch(`/api/organizer/events/${id}/cancel-request`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast(data.error || 'Could not withdraw your request', 'error'); return; }
      toast('Request withdrawn. Ticket sales have resumed.', 'success');
      load();
    } finally {
      setCancelBusy(false);
    }
  };

  // Who pays Ventry's 5% (062): changeable until the first ticket sells.
  const handleFeeSplit = async (next: FeeSplit) => {
    setFeeSaving(true);
    try {
      const res = await fetch(`/api/organizer/events/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fee_split: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast(data.error || 'Could not change who pays the fee', 'error'); return; }
      toast('Saved: buyers see the new prices straight away', 'success');
      load();
    } finally {
      setFeeSaving(false);
    }
  };

  const handleResubmit = async () => {
    setResubmitting(true);
    try {
      const res = await fetch(`/api/organizer/events/${id}/resubmit`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast(data.error || 'Could not resubmit your event', 'error'); return; }
      toast('Resubmitted. We’ll email you once it’s reviewed.', 'success');
      load();
    } finally {
      setResubmitting(false);
    }
  };

  const handleSaveBranding = async () => {
    setSavingBranding(true);
    try {
      const res = await fetch(`/api/organizer/events/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accent_color: accentColor,
          lineup: lineup.filter(a => a.name.trim() || a.liability === 'surprise'),
          allowed_email_domains: restrictedDomainsInput.split(',').map(d => d.trim()).filter(Boolean),
        }),
      });
      const data = await res.json();
      if (!res.ok) { toast(data.error || 'Update failed', 'error'); return; }
      toast('Branding updated', 'success');
      load();
    } finally {
      setSavingBranding(false);
    }
  };

  // The account email pre-fills the refund contact until the organiser types one.
  const policyValue: RefundPolicyDraft = { ...policyDraft, contactEmail: policyDraft.contactEmail ?? (event?.refund_policy ? undefined : accountEmail) };

  const draftPolicy = parseRefundPolicy(policyValue);
  const previewEvent: DetailEvent | null = event ? {
    id: event.id,
    slug: event.slug,
    name: event.event_name,
    category: event.category as EventCategory,
    description,
    date: date || event.date,
    time: time || event.time,
    event_mode: event.event_mode,
    venue: locationHidden ? 'Exact location undisclosed' : venue,
    address: locationHidden ? '' : address,
    city,
    landmark: landmark || null,
    lga: lga || null,
    addressRevealAt: locationHidden ? ((v: string) => (v ? new Date(`${v}:00+01:00`).toISOString() : null))(revealAt) : null,
    location_hidden: locationHidden,
    locationHidden,
    status: event.status === 'completed' ? 'completed' : 'approved',
    totalSold: event.total_sold,
    bannerColor: event.banner_color,
    banner_url: event.banner_url,
    headerBannerUrl: event.header_banner_url,
    accentColor,
    priceBeforeFees: event.price_before_fees === true,
    buyerFeeRate: event.buyer_fee_rate == null ? null : Number(event.buyer_fee_rate),
    flyerUrls: (event.flyer_urls ?? []).filter(Boolean).length ? (event.flyer_urls ?? []).filter(Boolean) : (event.banner_url ? [event.banner_url] : []),
    verified: false,
    refundPolicy: draftPolicy.ok ? draftPolicy.value : event.refund_policy,
    allowedEmailDomains: restrictedDomainsInput.split(',').map(d => d.trim()).filter(Boolean),
    lineup: lineup.filter(a => a.name.trim() || a.liability === 'surprise').map(a => ({ name: a.name, role: a.role, liability: a.liability, photoUrl: a.photoUrl ?? null })),
    tiers: event.tiers.map(t => ({ ...t, requiresCode: !!t.requires_code, allowedEmailDomains: t.allowed_email_domains?.length ? t.allowed_email_domains : null })),
    organizer: {
      id: me?.id ?? event.organizer_id,
      name: me?.name ?? displayName,
      email: '',
      phone: '',
      tier: 'Standard',
      verified: !!me?.verified,
      memberSince: me?.member_since ?? '',
      eventsHosted: 0,
      handle: me?.handle ?? null,
      avatar_url: me?.avatar_url ?? null,
      kycStatus: 'approved',
      socials: me?.socials,
    },
  } : null;

  const handleSaveContact = async () => {
    setSavingContact(true);
    try {
      const res = await fetch(`/api/organizer/events/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ venue_contact_name: contactName, venue_contact_phone: contactPhone }),
      });
      const data = await res.json();
      if (!res.ok) { toast(data.error || 'Could not save the venue contact', 'error'); return; }
      toast('Venue contact saved. Ventry will call to confirm your booking.', 'success');
      load();
    } finally {
      setSavingContact(false);
    }
  };

  const handleSavePolicy = async () => {
    const parsed = parseRefundPolicy(policyValue);
    if (!parsed.ok) { toast(parsed.error, 'error'); return; }
    if (!policyConfirmed) { toast('Tick the confirmation to publish your refund policy', 'error'); return; }
    setSavingPolicy(true);
    try {
      const res = await fetch(`/api/organizer/events/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refund_policy: parsed.value }),
      });
      const data = await res.json();
      if (!res.ok) { toast(data.error || 'Could not save the refund policy', 'error'); return; }
      toast('Refund policy published', 'success');
      load();
    } finally {
      setSavingPolicy(false);
    }
  };

  const addAct = () => setLineup(p => [...p, { name: '', role: '', liability: 'guest' }]);
  const removeAct = (index: number) => setLineup(p => p.filter((_, i) => i !== index));
  const updateAct = (index: number, field: 'name' | 'role', value: string) =>
    setLineup(p => p.map((a, i) => (i === index ? { ...a, [field]: value } : a)));
  const updateLiability = (index: number, liability: LineupLiability) =>
    setLineup(p => p.map((a, i) => {
      if (i === index) return { ...a, liability };
      if (liability === 'headliner' && a.liability === 'headliner') return { ...a, liability: 'guest' };
      return a;
    }));
  const [uploadingLineupPhoto, setUploadingLineupPhoto] = useState<number | null>(null);
  const handleLineupPhotoChange = async (index: number, file: File) => {
    setUploadingLineupPhoto(index);
    try {
      const fd = new FormData();
      fd.append('photo', file);
      const res = await fetch(`/api/organizer/events/${id}/lineup-photo`, { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok) { toast(data.error || 'Photo upload failed', 'error'); return; }
      setLineup(p => p.map((a, i) => (i === index ? { ...a, photoUrl: data.data.url } : a)));
    } finally {
      setUploadingLineupPhoto(null);
    }
  };

  // Bridges BannerCropInput's two separate callbacks (onColorExtracted fires
  // just before onCropped, both synchronously inside its confirmCrop) so the
  // upload handler below can persist the extracted colour in the SAME
  // request cycle as the image — applying it via local setState instead
  // would just get clobbered by the load() refetch a moment later, since the
  // server wouldn't have the new colour yet.
  const pendingExtractedColorRef = useRef<string | null>(null);
  const [colorManuallySet, setColorManuallySet] = useState(false);

  const persistExtractedColorIfAny = async () => {
    const hex = pendingExtractedColorRef.current;
    pendingExtractedColorRef.current = null;
    if (!hex || colorManuallySet) return;
    setAccentColor(hex);
    await fetch(`/api/organizer/events/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accent_color: hex }),
    }).catch(() => {});
  };

  // Flyers (061): up to 3, saved as they change. The first is the main flyer.
  const [flyerBusy, setFlyerBusy] = useState(false);
  const flyerList = (): string[] => {
    if (!event) return [];
    const list = (event.flyer_urls ?? []).filter(Boolean);
    return list.length ? list : (event.banner_url ? [event.banner_url] : []);
  };
  const flyerRequest = async (doIt: () => Promise<Response>, done: string, isMain: boolean) => {
    setFlyerBusy(true);
    try {
      const res = await doIt();
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast(data.error || 'Could not update flyers', 'error'); return; }
      toast(done, 'success');
      if (isMain) await persistExtractedColorIfAny();
      else pendingExtractedColorRef.current = null;
      load();
    } finally {
      setFlyerBusy(false);
    }
  };
  const uploadFlyer = (file: File, index: number | null) => {
    const fd = new FormData();
    fd.append('flyer', file);
    if (index !== null) fd.append('index', String(index));
    return fetch(`/api/organizer/events/${id}/flyers`, { method: 'POST', body: fd });
  };
  const handleAddFlyer = (file: File) =>
    flyerRequest(() => uploadFlyer(file, null), 'Flyer added', flyerList().length === 0);
  const handleReplaceFlyer = (index: number, file: File) =>
    flyerRequest(() => uploadFlyer(file, index), 'Flyer replaced', index === 0);
  const handleRemoveFlyer = (index: number) => {
    if (!window.confirm('Remove this flyer?')) return;
    return flyerRequest(() => fetch(`/api/organizer/events/${id}/flyers?index=${index}`, { method: 'DELETE' }), 'Flyer removed', false);
  };
  const handleMoveFlyer = (from: number, to: number) => {
    const order = [...flyerList()];
    if (to < 0 || to >= order.length) return;
    [order[from], order[to]] = [order[to], order[from]];
    return flyerRequest(() => fetch(`/api/organizer/events/${id}/flyers`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order }),
    }), to === 0 ? 'Main flyer changed' : 'Flyer order saved', false);
  };

  const handleHeaderBannerChange = async (file: File) => {
    const fd = new FormData();
    fd.append('headerBanner', file);
    const res = await fetch(`/api/organizer/events/${id}/header-banner`, { method: 'POST', body: fd });
    const data = await res.json();
    if (!res.ok) { toast(data.error || 'Upload failed', 'error'); return; }
    toast('Header banner updated', 'success');
    await persistExtractedColorIfAny();
    load();
  };

  const handleDeleteTier = async (tierId: string, tierName: string) => {
    if (!window.confirm(`Remove the "${tierName}" tier? This can't be undone.`)) return;
    const res = await fetch(`/api/organizer/events/${id}/tiers/${tierId}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { toast(data.error || 'Could not remove tier', 'error'); return; }
    toast('Tier removed', 'success');
    if (editingTierId === tierId) setEditingTierId(null);
    load();
  };

  const handleSaveTier = async (tierId: string, updates: { name?: string; price?: number; available?: number; description?: string | null }) => {
    const res = await fetch(`/api/organizer/events/${id}/tiers/${tierId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    });
    const data = await res.json();
    if (!res.ok) { toast(data.error || 'Update failed', 'error'); return; }
    toast('Tier updated', 'success');
    setEditingTierId(null);
    load();
  };

  const handleAddTier = async () => {
    if (!newTierName || newTierQty === '') return;
    const gateProblem = gatesDraftProblem(newTierGates, newTierName);
    if (gateProblem) { toast(gateProblem, 'error'); return; }
    setAddingLoading(true);
    try {
      const res = await fetch(`/api/organizer/events/${id}/tiers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newTierName, price: newTierPrice || 0, quantity: newTierQty, description: newTierDesc, ...gatesPayload(newTierGates) }),
      });
      const data = await res.json();
      if (!res.ok) { toast(data.error || 'Failed to add tier', 'error'); return; }
      toast('Tier added', 'success');
      setAddingTier(false);
      setNewTierName(''); setNewTierPrice(''); setNewTierQty('');
      setNewTierDesc('');
      setNewTierGates(EMPTY_GATES);
      load();
    } finally {
      setAddingLoading(false);
    }
  };

  const handleDownload = async () => {
    setDownloadLoading(true);
    try {
      const res = await fetch(`/api/organizer/events/${id}/attendees`);
      if (!res.ok) { toast('Failed to generate attendee list', 'error'); return; }
      const blob = await res.blob();
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      a.href = url;
      a.download = `${event?.event_name ?? 'attendees'}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } finally {
      setDownloadLoading(false);
    }
  };

  const handleAddAffiliate = async () => {
    if (!newAffiliateName.trim()) return;
    setAddingAffiliate(true);
    try {
      const res = await fetch(`/api/organizer/events/${id}/affiliates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newAffiliateName.trim() }),
      });
      const data = await res.json();
      if (!res.ok) { toast(data.error || 'Failed to add affiliate', 'error'); return; }
      toast('Affiliate added', 'success');
      setNewAffiliateName('');
      loadAffiliates();
    } finally {
      setAddingAffiliate(false);
    }
  };

  const handleCopyAffiliateLink = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
      toast('Affiliate link copied', 'success');
    } catch {
      toast('Could not copy link', 'error');
    }
  };

  const handleCopyLink = async () => {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const url = `${origin}/${event?.slug ?? `events/${id}`}`;
    try {
      await navigator.clipboard.writeText(url);
      toast('Ticket link copied', 'success');
    } catch {
      toast('Could not copy link', 'error');
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>Loading event...</p>
      </div>
    );
  }

  if (!event) return null;

  const totalAvailable = event.tiers.reduce((s, t) => s + t.available, 0);
  const totalSold      = event.tiers.reduce((s, t) => s + t.sold, 0);
  const allSoldOut     = totalAvailable > 0 && totalSold >= totalAvailable;
  // Events go live immediately now, so "approved" no longer implies buyers
  // exist — the real gate for name-locking and the refund-window/change-cap
  // system is whether anyone has actually bought a ticket yet.
  const hasSales       = totalSold > 0;

  return (
    <div className="max-w-3xl flex flex-col gap-6">
      {/* Back + header */}
      <div>
        <Link href="/organizer/events" className="inline-flex items-center gap-1.5 text-sm mb-4"
          style={{ color: 'var(--color-text-muted)' }}>
          <ArrowLeft size={14} />Back to Events
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold" style={{ color: 'var(--color-text)', fontFamily: 'var(--font-syne), sans-serif' }}>
              {event.event_name}
            </h1>
            <p className="text-sm mt-0.5" style={{ color: 'var(--color-text-muted)' }}>
              {formatShortDate(event.date)} &bull; {event.event_mode === 'online' ? 'Online Event' : `${event.venue}, ${event.city}`}
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <Button size="sm" variant="outline" onClick={() => setPreviewing(true)}><Eye size={14} />Preview page</Button>
            {allSoldOut && <Badge variant="gray">Sold Out</Badge>}
            {event.status === 'approved' && (isInactive(event.goes_live_at)
              ? <Badge variant="gray">Inactive</Badge>
              : isScheduled(event.goes_live_at)
              ? <Badge variant="amber">Scheduled</Badge>
              : <Badge variant="green">Live</Badge>)}
            {event.status === 'under_review' && <Badge variant="amber">Under Review</Badge>}
            {event.status === 'rejected'     && <Badge variant="red">Rejected</Badge>}
            {event.status === 'completed'    && <Badge variant="blue">Completed</Badge>}
          </div>
        </div>
      </div>

      {/* Venue to be announced (061) */}
      {event.venue_tba && event.event_mode !== 'online' && (
        <div className="rounded-xl border p-5 flex items-start gap-3"
          style={{ backgroundColor: event.sales_paused_reason === 'venue_missing' ? '#ef444410' : '#f59e0b10', borderColor: event.sales_paused_reason === 'venue_missing' ? '#ef444440' : '#f59e0b40' }}>
          <AlertTriangle size={18} className="flex-shrink-0 mt-0.5" style={{ color: event.sales_paused_reason === 'venue_missing' ? '#ef4444' : '#f59e0b' }} />
          <div className="text-sm flex flex-col gap-1">
            <p className="font-semibold" style={{ color: 'var(--color-text)' }}>
              {event.sales_paused_reason === 'venue_missing' ? 'Ticket sales are paused: the venue is overdue' : `Add your venue by ${fmtVenueDeadline(event.date, event.time)}`}
            </p>
            <p style={{ color: 'var(--color-text-muted)' }}>
              {event.sales_paused_reason === 'venue_missing'
                ? 'The venue had to be added at least 7 days before the event. Add it now under Event Details to resume sales; Ventry may otherwise cancel the event and refund buyers through the normal process.'
                : `Buyers currently see only ${[event.lga, event.city].filter(Boolean).join(', ')}. The venue must be added at least ${VENUE_DEADLINE_DAYS} days before the event, or ticket sales pause and the event may be cancelled. When you add it under Event Details, everyone with a ticket is emailed it.`}
            </p>
            {!editingInfo && (
              <div className="mt-1"><Button size="sm" onClick={() => setEditingInfo(true)}><Pencil size={13} />Add the venue</Button></div>
            )}
          </div>
        </div>
      )}

      {/* Review gate (053): nothing is public until an admin approves it. */}
      {event.status === 'under_review' && (
        <div className="rounded-xl border p-5 flex items-start gap-3"
          style={{ backgroundColor: '#f59e0b10', borderColor: '#f59e0b40' }}>
          <Clock size={18} className="flex-shrink-0 mt-0.5" style={{ color: '#f59e0b' }} />
          <div className="text-sm flex flex-col gap-1">
            <p className="font-semibold" style={{ color: 'var(--color-text)' }}>Your event is being reviewed</p>
            <p style={{ color: 'var(--color-text-muted)' }}>
              Our team checks every event before it goes public. This usually takes less than 24 hours, and we&apos;ll email you as soon as it&apos;s approved.
              Until then your event page is hidden and tickets aren&apos;t on sale.
            </p>
            <p style={{ color: 'var(--color-text-muted)' }}>
              You can keep editing details, tiers and staff IDs while you wait.
              {event.event_mode === 'physical' && !event.venue_proof_url && ' Uploading your venue proof below helps us approve it faster.'}
            </p>
          </div>
        </div>
      )}
      {event.status === 'rejected' && (
        <div className="rounded-xl border p-5 flex flex-col gap-3"
          style={{ backgroundColor: '#ef444410', borderColor: '#ef444440' }}>
          <div className="flex items-start gap-3">
            <AlertTriangle size={18} className="flex-shrink-0 mt-0.5" style={{ color: '#ef4444' }} />
            <div className="text-sm flex flex-col gap-1">
              <p className="font-semibold" style={{ color: 'var(--color-text)' }}>Your event wasn&apos;t approved yet</p>
              {event.rejection_reason && (
                <p style={{ color: 'var(--color-text)' }}><strong>What we need:</strong> {event.rejection_reason}</p>
              )}
              <p style={{ color: 'var(--color-text-muted)' }}>Fix the details below, then resubmit it. It goes back into our review queue.</p>
            </div>
          </div>
          <div>
            <Button size="sm" onClick={handleResubmit} disabled={resubmitting}>
              <RotateCcw size={13} />{resubmitting ? 'Resubmitting...' : 'Resubmit for review'}
            </Button>
          </div>
        </div>
      )}

      {/* Scheduled go-live: movable until the event is live; an event that's
          live but hasn't sold anything yet can still be scheduled. While it's
          waiting for review the time can be set too: it goes on sale at
          approval or at that time, whichever is later. */}
      {(event.status === 'under_review' || event.status === 'rejected') && (
        <div className="rounded-xl border p-5 flex flex-col gap-4"
          style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
          <div>
            <h2 className="font-semibold" style={{ color: 'var(--color-text)' }}>When tickets go on sale</h2>
            <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-muted)' }}>
              {isInactive(event.goes_live_at)
                ? 'Once approved, your event stays inactive (hidden, no tickets on sale) until you make it active here.'
                : isScheduled(event.goes_live_at)
                ? <>Once approved, tickets go on sale at <strong style={{ color: 'var(--color-text)' }}>{fmtGoLive(event.goes_live_at as string)}</strong>. If approval comes after that, they go on sale the moment it&apos;s approved.</>
                : 'Tickets go on sale the moment your event is approved. You can pick a later time instead.'}
            </p>
          </div>
          <GoLiveField scheduled={goLiveScheduled} onScheduledChange={setGoLiveScheduled} value={goLiveAt} onChange={setGoLiveAt}
            nowLabel="As soon as it's approved" inactive={goLiveInactive} onInactiveChange={setGoLiveInactive}
            inactiveLabel="Approved, but hidden until I turn it on" />
          <div>
            <Button size="sm" onClick={handleSaveGoLive} disabled={savingGoLive}>
              {savingGoLive ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </div>
      )}
      {event.status === 'approved' && (isScheduled(event.goes_live_at) || !hasSales) && (
        <div className="rounded-xl border p-5 flex flex-col gap-4"
          style={{ backgroundColor: 'var(--color-surface)', borderColor: isScheduled(event.goes_live_at) ? '#f59e0b55' : 'var(--color-border)' }}>
          <div>
            <h2 className="font-semibold" style={{ color: 'var(--color-text)' }}>
              {isInactive(event.goes_live_at) ? 'Your event is inactive' : 'When tickets go on sale'}
            </h2>
            <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-muted)' }}>
              {isInactive(event.goes_live_at)
                ? 'It’s approved, but hidden from the public with no tickets on sale. Make it active now, or schedule a time.'
                : isScheduled(event.goes_live_at)
                ? <>Hidden from the public until <strong style={{ color: 'var(--color-text)' }}>{fmtGoLive(event.goes_live_at as string)}</strong>. Move it to any time, or go live now.</>
                : 'Your event is live. Nothing has sold yet, so you can still make it inactive, or take it off sale until a time you choose.'}
            </p>
          </div>
          <GoLiveField scheduled={goLiveScheduled} onScheduledChange={setGoLiveScheduled} value={goLiveAt} onChange={setGoLiveAt}
            nowLabel={isScheduled(event.goes_live_at) ? 'Put tickets on sale right away' : 'Keep it on sale'}
            inactive={goLiveInactive} onInactiveChange={setGoLiveInactive}
            inactiveLabel={isInactive(event.goes_live_at) ? 'Stay hidden for now' : 'Hide it until I turn it back on'} />
          <div>
            <Button size="sm" onClick={handleSaveGoLive} disabled={savingGoLive}>
              {savingGoLive ? 'Saving...'
                : goLiveInactive ? (isInactive(event.goes_live_at) ? 'Save' : 'Make inactive')
                : goLiveScheduled ? 'Save go-live time'
                : isInactive(event.goes_live_at) ? 'Make active now'
                : isScheduled(event.goes_live_at) ? 'Go live now' : 'Save'}
            </Button>
          </div>
        </div>
      )}

      {/* Stats */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        {[
          { label: 'Total Sold', value: totalSold.toLocaleString() },
          { label: 'Total Available', value: totalAvailable.toLocaleString() },
          { label: 'Net Revenue', value: formatNGN(Math.round(event.tiers.reduce((s, t) => s + t.price * t.sold - Number(t.discount_total ?? 0), 0) * (1 - (event.host_fee_rate == null ? platformFeeRate : Number(event.host_fee_rate))))) },
        ].map(({ label, value }) => (
          <div key={label} className="rounded-xl border p-4"
            style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
            <p className="text-xs mb-1" style={{ color: 'var(--color-text-muted)' }}>{label}</p>
            <p className="text-xl font-bold" style={{ color: 'var(--color-text)' }}>{value}</p>
          </div>
        ))}
      </div>

      {/* Fee split (062): locked once a ticket sells. Hidden for an event on a
          custom fee deal set by Ventry (rates stored, no named split), so the
          organiser isn't shown a standard option that doesn't apply. */}
      {FEE_SPLIT_ENABLED && !(event.fee_split == null && event.host_fee_rate != null) && (
      <div className="rounded-xl border p-5" style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
        <FeeSplitField
          value={isFeeSplit(event.fee_split) ? event.fee_split : DEFAULT_FEE_SPLIT}
          onChange={handleFeeSplit}
          organizerRate={platformFeeRate}
          tiers={event.tiers.map(t => ({ name: t.name, price: Number(t.price) || 0 }))}
          disabled={hasSales || feeSaving}
          lockedReason={hasSales ? 'Tickets have been sold under this setting, so it can’t be changed.' : undefined}
        />
      </div>
      )}

      {/* Ticket tiers */}
      <div className="rounded-xl border p-5 flex flex-col gap-4"
        style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
        <div className="flex items-center justify-between">
          <h2 className="font-semibold" style={{ color: 'var(--color-text)' }}>Ticket Tiers</h2>
          <Button size="sm" variant="outline" onClick={() => setAddingTier(v => !v)}>
            <Plus size={13} />Add Tier
          </Button>
        </div>

        {event.tiers.length === 0 && (
          <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>No tiers configured.</p>
        )}

        {[...event.tiers].sort((a, b) => a.price - b.price).map(tier => (
          editingTierId === tier.id
            ? <EditTierRow
                key={tier.id}
                tier={tier}
                onSave={updates => handleSaveTier(tier.id, updates)}
                onCancel={() => setEditingTierId(null)}
              />
            : (
              <div key={tier.id} className="flex flex-col gap-2">
                <TierProgress tier={tier} />
                <div className="flex items-center gap-4">
                  <button
                    className="text-xs flex items-center gap-1"
                    style={{ color: 'var(--color-text-dim)' }}
                    onClick={() => setEditingTierId(tier.id)}
                  >
                    <Pencil size={11} />Edit tier
                  </button>
                  <button
                    className="text-xs flex items-center gap-1"
                    style={{ color: accessTierId === tier.id ? 'var(--color-purple-light)' : 'var(--color-text-dim)' }}
                    aria-expanded={accessTierId === tier.id}
                    onClick={() => setAccessTierId(cur => (cur === tier.id ? null : tier.id))}
                  >
                    <KeyRound size={11} />Who can buy{tier.requires_code || tier.allowed_email_domains?.length ? ' (restricted)' : ''}
                  </button>
                  {tier.sold === 0 && event.tiers.length > 1 && (
                    <button
                      className="text-xs flex items-center gap-1"
                      style={{ color: 'var(--color-red)' }}
                      onClick={() => handleDeleteTier(tier.id, tier.name)}
                    >
                      <Trash2 size={11} />Remove
                    </button>
                  )}
                </div>
                {domainConflict(event.allowed_email_domains, tier.allowed_email_domains) && accessTierId !== tier.id && (
                  <DomainConflictWarning eventDomains={event.allowed_email_domains ?? []} tierName={tier.name} />
                )}
                {accessTierId === tier.id && <TierAccessPanel eventId={event.id} tier={tier} onChanged={load} eventDomains={event.allowed_email_domains} />}
              </div>
            )
        ))}

        {addingTier && (
          <div className="rounded-lg border p-4 flex flex-col gap-3" style={{ borderColor: 'var(--color-border)', backgroundColor: 'var(--color-surface-2)' }}>
            <p className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>New Tier</p>
            <div className="grid grid-cols-3 gap-3">
              <Input label="Name" value={newTierName} onChange={e => setNewTierName(e.target.value)} placeholder="e.g. VIP" />
              <Input label="Price (NGN, 0 = Free)" type="number" value={newTierPrice} onChange={e => setNewTierPrice(e.target.value)} placeholder="5000" min="0" />
              <Input label="Quantity" type="number" value={newTierQty} onChange={e => setNewTierQty(e.target.value)} placeholder="100" min="1" />
              <Textarea label="Tier description" value={newTierDesc} onChange={e => setNewTierDesc(e.target.value)} placeholder="What does this ticket include?" rows={3} className="col-span-3" />
            </div>
            <TierGateFields value={newTierGates} onChange={setNewTierGates} eventDomains={event.allowed_email_domains ?? []} />
            <div className="flex gap-2">
              <Button size="sm" disabled={addingLoading || !newTierName || !newTierQty} onClick={handleAddTier}>
                <Check size={13} />Add Tier
              </Button>
              <Button size="sm" variant="outline" disabled={addingLoading} onClick={() => { setAddingTier(false); setNewTierName(''); setNewTierPrice(''); setNewTierQty(''); setNewTierGates(EMPTY_GATES); }}>
                <X size={13} />Cancel
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Discount codes (065): coupon-style, entered by buyers at checkout. */}
      <DiscountCodesPanel eventId={event.id} tiers={event.tiers.map(t => ({ id: t.id, name: t.name, price: Number(t.price) || 0 }))} />

      {/* Sponsor monitor links (056): high up, next to the sales figures they share. */}
      <MonitorLinksPanel eventId={event.id} />

      {/* Event info editing */}
      <div className="rounded-xl border p-5 flex flex-col gap-4"
        style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
        <div className="flex items-center justify-between">
          <div>
            <h2 className="font-semibold" style={{ color: 'var(--color-text)' }}>Event Details</h2>
            {hasSales && (
              <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-dim)' }}>
                Name is locked once tickets are selling. Changing the date or venue notifies every buyer and gives them a 48-hour refund option.
              </p>
            )}
          </div>
          {!editingInfo && (
            <Button size="sm" variant="outline" onClick={() => setEditingInfo(true)}>
              <Pencil size={13} />Edit
            </Button>
          )}
        </div>

        {editingInfo ? (
          <div className="flex flex-col gap-4">
            {!hasSales && (
              <>
                <Input label="Event Name" value={eventName} onChange={e => setEventName(e.target.value)} maxLength={150}
                  helper="Your event link stays the same if you rename it, so flyers and shared links keep working." />
                <Select label="Event Type" options={EVENT_TYPES} value={category} onChange={e => setCategory(e.target.value)} />
              </>
            )}
            <Textarea label="Description" value={description} onChange={e => setDescription(e.target.value)} rows={8} />
            <div className="grid grid-cols-2 gap-3">
              <Input label="Event Date" type="date" value={date} onChange={e => setDate(e.target.value)} />
              <Input label="Start Time" type="time" value={time} onChange={e => setTime(e.target.value)} />
            </div>
            {hasSales && (date !== event.date) && (
              <div className="rounded-lg px-4 py-3 flex items-start gap-2 text-sm" style={{ backgroundColor: '#f59e0b10', border: '1px solid #f59e0b30' }}>
                <AlertTriangle size={15} className="flex-shrink-0 mt-0.5" style={{ color: 'var(--color-amber)' }} />
                <p style={{ color: 'var(--color-text-muted)' }}>
                  Saving this date change emails every current ticket holder. Their tickets stay valid; if your refund policy offers a refund on postponement, they get 30 days to claim one, and you pay the claims from one list at the end. This counts as your event&apos;s one postponement: after it, the date and venue can&apos;t move again. A new date must be within 30 days of the original and at least 7 days away, and nothing can move in the last 7 days before the event.
                </p>
              </div>
            )}
            {event.event_mode === 'online' ? (
              <>
                <Input label="Meeting Link" value={meetingLink} onChange={e => setMeetingLink(e.target.value)} placeholder="https://zoom.us/j/..." />
                <Input label="Passcode (optional)" value={meetingPasscode} onChange={e => setMeetingPasscode(e.target.value)} placeholder="e.g. 482913" />
                <div className="rounded-lg px-4 py-3 text-sm" style={{ backgroundColor: 'var(--color-surface-2)', color: 'var(--color-text-muted)' }}>
                  If you change this link after tickets are already sold, buyers who already received the old link will be emailed the new one.
                </div>
              </>
            ) : (
              <>
                {event.venue_tba && (
                  <p className="text-xs rounded-lg px-3 py-2" style={{ backgroundColor: '#f59e0b10', border: '1px solid #f59e0b30', color: 'var(--color-text-muted)' }}>
                    Venue to be announced. Fill in the venue name and address to announce it; everyone with a ticket is emailed it straight away.
                    Leave them empty to keep it as “to be announced” (deadline {fmtVenueDeadline(event.date, event.time)}).
                  </p>
                )}
                <Input label="Venue Name" value={venue} onChange={e => setVenue(e.target.value)} placeholder={event.venue_tba ? 'Not announced yet' : undefined} />
                <Input label="Venue Address" value={address} onChange={e => setAddress(e.target.value)} />
                <Input label="City" value={city} onChange={e => setCity(e.target.value)} />
                <Input label="Local Government Area (LGA)" value={lga} onChange={e => setLga(e.target.value)} placeholder="e.g. Enugu East" helper="Always shown to buyers, even when the street address is hidden." />
                <Input label="Nearby Landmark" value={landmark} onChange={e => setLandmark(e.target.value)} placeholder="e.g. Landmark Towers, Victoria Island" />
                {hasSales && (venue !== event.venue || address !== event.address || city !== event.city) && (
                  <div className="rounded-lg px-4 py-3 flex items-start gap-2 text-sm" style={{ backgroundColor: '#f59e0b10', border: '1px solid #f59e0b30' }}>
                    <AlertTriangle size={15} className="flex-shrink-0 mt-0.5" style={{ color: 'var(--color-amber)' }} />
                    <p style={{ color: 'var(--color-text-muted)' }}>
                      Saving this venue change emails every current ticket holder. Their tickets stay valid; if your refund policy offers a refund on a venue change, they get 30 days to claim one, and you pay the claims from one list at the end. This counts as your event&apos;s one postponement: after it, the date and venue can&apos;t move again. A new date must be within 30 days of the original and at least 7 days away, and nothing can move in the last 7 days before the event.
                    </p>
                  </div>
                )}
                <label className="flex items-start gap-3 rounded-lg border px-4 py-3 cursor-pointer"
                  style={{ borderColor: 'var(--color-border)', backgroundColor: 'var(--color-surface-2)' }}>
                  <input
                    type="checkbox"
                    checked={locationHidden}
                    onChange={e => setLocationHidden(e.target.checked)}
                    className="mt-0.5 flex-shrink-0 w-4 h-4 rounded accent-[var(--color-purple)]"
                  />
                  <span className="text-sm leading-relaxed" style={{ color: 'var(--color-text-muted)' }}>
                    Hide the street address until a time I choose. The date, city and LGA are always shown, and Ventry emails the address to ticket holders at the reveal time.
                  </span>
                </label>
                {locationHidden && (
                  <Input
                    label="Reveal the address at"
                    type="datetime-local"
                    value={revealAt}
                    onChange={e => setRevealAt(e.target.value)}
                    helper="Nigeria time. No later than 24 hours before your event starts."
                  />
                )}
              </>
            )}
            <div className="flex gap-2">
              <Button size="sm" disabled={savingInfo} onClick={handleSaveInfo}><Check size={13} />Save</Button>
              <Button size="sm" variant="outline" disabled={savingInfo} onClick={() => {
                setEditingInfo(false);
                setDescription(event.description);
                setVenue(event.venue);
                setAddress(event.address);
                setCity(event.city);
                setLandmark(event.landmark ?? '');
                setLga(event.lga ?? '');
                setRevealAt(((iso: string | null) => (iso ? new Date(new Date(iso).getTime() + 60 * 60 * 1000).toISOString().slice(0, 16) : ''))(event.address_reveal_at));
                setLocationHidden(Boolean(event.location_hidden));
                setMeetingLink(event.meeting_link ?? '');
                setMeetingPasscode(event.meeting_passcode ?? '');
              }}>
                <X size={13} />Cancel
              </Button>
            </div>
          </div>
        ) : event.event_mode === 'online' ? (
          <div className="flex flex-col gap-2 text-sm">
            <p style={{ color: 'var(--color-text-muted)' }}>{event.description}</p>
            <p style={{ color: 'var(--color-text-dim)' }}>Meeting link: {event.meeting_link || 'Not set'}</p>
            {event.meeting_passcode && (
              <p style={{ color: 'var(--color-text-dim)' }}>Passcode: {event.meeting_passcode}</p>
            )}
            <p className="text-xs" style={{ color: 'var(--color-text-dim)' }}>
              Not shown to buyers on Ventry — delivered automatically by email before the event.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-2 text-sm">
            <p style={{ color: 'var(--color-text-muted)' }}>{event.description}</p>
            <div className="mt-1 flex items-center gap-2" style={{ color: event.location_hidden ? 'var(--color-amber)' : 'var(--color-green)' }}>
              {event.location_hidden ? <EyeOff size={14} /> : <Eye size={14} />}
              <span>{event.location_hidden ? 'Exact location hidden from public page' : 'Exact location visible publicly'}</span>
            </div>
            <p style={{ color: 'var(--color-text-dim)' }}>{event.venue}</p>
            <p style={{ color: 'var(--color-text-dim)' }}>{event.address}, {event.city}</p>
            {event.landmark && (
              <p style={{ color: 'var(--color-text-dim)' }}>Landmark: {event.landmark}</p>
            )}
          </div>
        )}
      </div>

      {/* Flyer upload */}
      <div className="rounded-xl border p-5 flex flex-col gap-3"
        style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
        <FlyersField
          items={flyerList().map((u, i) => ({ key: `${i}-${u}`, src: u }))}
          onAdd={handleAddFlyer}
          onReplace={handleReplaceFlyer}
          onRemove={handleRemoveFlyer}
          onMove={handleMoveFlyer}
          onColorExtracted={hex => { pendingExtractedColorRef.current = hex; }}
          busy={flyerBusy}
        />
      </div>

      {/* Header banner upload */}
      <div className="rounded-xl border p-5 flex flex-col gap-3"
        style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
        <BannerCropInput
          label="Event Page Header Banner (optional)"
          currentUrl={event.header_banner_url}
          ratio={2}
          minWidth={1200}
          minHeight={600}
          safeZoneHint
          onCropped={handleHeaderBannerChange}
          onColorExtracted={hex => { pendingExtractedColorRef.current = hex; }}
          buttonText={event.header_banner_url ? 'Click to replace header banner' : 'Click or drag to upload a wide header banner'}
        />
        <p className="text-xs" style={{ color: 'var(--color-text-dim)' }}>
          Shown as the fixed header on your event page. Leave empty to keep using the flyer there instead.
        </p>
      </div>

      {/* Accent colour + lineup */}
      <div className="rounded-xl border p-5 flex flex-col gap-5"
        style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
        <h2 className="font-semibold" style={{ color: 'var(--color-text)' }}>Branding</h2>

        <div>
          <p className="text-sm font-medium mb-1.5" style={{ color: 'var(--color-text)' }}>Accent Colour</p>
          <p className="text-xs mb-3" style={{ color: 'var(--color-text-dim)' }}>Tints your whole event page: the background, cards, ticket panel and buy button. In light mode it sits on white, in dark mode on Ventry&apos;s purple-black. Auto-adjusted for readability in both themes; use Preview to check both.</p>
          <div className="flex flex-wrap gap-2.5">
            <button
              type="button"
              onClick={() => { setColorManuallySet(true); setAccentColor(null); }}
              className="w-9 h-9 rounded-full border-2 flex items-center justify-center text-[9px] font-semibold"
              style={{
                borderColor: accentColor === null ? 'var(--color-text)' : 'var(--color-border)',
                backgroundColor: 'var(--color-surface-2)',
                color: 'var(--color-text-muted)',
              }}
              title="Default (Ventry Purple)"
            >
              Default
            </button>
            {ACCENT_COLOR_PRESETS.map(preset => (
              <button
                key={preset.hex}
                type="button"
                onClick={() => { setColorManuallySet(true); setAccentColor(preset.hex); }}
                className="w-9 h-9 rounded-full border-2"
                style={{ backgroundColor: preset.hex, borderColor: accentColor === preset.hex ? 'var(--color-text)' : 'transparent' }}
                title={preset.name}
                aria-label={preset.name}
              />
            ))}
            {accentColor && !ACCENT_COLOR_PRESETS.some(p => p.hex === accentColor) && (
              <button
                type="button"
                className="w-9 h-9 rounded-full border-2"
                style={{ backgroundColor: accentColor, borderColor: 'var(--color-text)' }}
                title="Detected from your image"
                aria-label="Detected colour"
                disabled
              />
            )}
          </div>
        </div>

        <div>
          <p className="text-sm font-medium mb-1.5" style={{ color: 'var(--color-text)' }}>Lineup</p>
          <div className="flex flex-col gap-2 mb-2">
            {lineup.map((act, i) => {
              const liability: LineupLiability = act.liability ?? 'guest';
              return (
                <div key={i} className="rounded-lg border p-3 flex flex-col gap-3" style={{ borderColor: 'var(--color-border)', backgroundColor: 'var(--color-surface-2)' }}>
                  <div className="flex items-start gap-3">
                    <div className="grid grid-cols-2 gap-3 flex-1">
                      <Input label="Name" value={act.name} onChange={e => updateAct(i, 'name', e.target.value)} placeholder="e.g. Burna Boy" />
                      <Input label="Role" value={act.role} onChange={e => updateAct(i, 'role', e.target.value)} placeholder="e.g. DJ, Opening Act" />
                    </div>
                    <button type="button" onClick={() => removeAct(i)} className="mt-5" style={{ color: 'var(--color-red)' }}><X size={16} /></button>
                  </div>
                  <Select
                    label="Billing"
                    options={LIABILITY_OPTIONS}
                    value={liability}
                    onChange={e => updateLiability(i, e.target.value as LineupLiability)}
                  />
                  <p className="text-xs" style={{ color: 'var(--color-text-dim)' }}>{LIABILITY_HINT[liability]}</p>
                  <label className="flex items-center gap-3 text-xs cursor-pointer" style={{ color: 'var(--color-text-muted)' }}>
                    {act.photoUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={act.photoUrl} alt="" className="w-9 h-9 rounded-full object-cover" />
                    ) : (
                      <span className="w-9 h-9 rounded-full flex items-center justify-center" style={{ backgroundColor: 'var(--color-surface)' }}><Upload size={13} /></span>
                    )}
                    <input type="file" className="sr-only" accept="image/*" disabled={uploadingLineupPhoto === i} onChange={e => { const f = e.target.files?.[0]; if (f) handleLineupPhotoChange(i, f); }} />
                    {uploadingLineupPhoto === i ? 'Uploading…' : act.photoUrl ? 'Change photo' : 'Add photo (optional)'}
                  </label>
                </div>
              );
            })}
          </div>
          <button type="button" onClick={addAct} className="flex items-center gap-2 text-sm font-medium" style={{ color: 'var(--color-purple-light)' }}>
            <Plus size={16} />Add Lineup Act
          </button>
        </div>

        <div>
          <p className="text-sm font-medium mb-1.5" style={{ color: 'var(--color-text)' }}>Restrict to Email Domains</p>
          <p className="text-xs mb-3" style={{ color: 'var(--color-text-dim)' }}>
            Only buyers with an email at one of these domains can check out. Leave blank for a normal, open event.
          </p>
          <Input
            value={restrictedDomainsInput}
            onChange={e => setRestrictedDomainsInput(e.target.value)}
            placeholder="e.g. nileuniversity.edu.ng, unilag.edu.ng"
            helper="Comma-separated. No @ needed."
          />
        </div>

        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={savingBranding} onClick={handleSaveBranding}>
            {savingBranding ? 'Saving…' : 'Save Branding'}
          </Button>
          <Button size="sm" variant="outline" onClick={() => setPreviewing(true)}><Eye size={14} />Preview before saving</Button>
        </div>
      </div>

      {/* Event verification (Organiser Terms 4.2) */}
      {event.event_mode !== 'online' && (
        <div className="rounded-xl border p-5 flex flex-col gap-3"
          style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
          <div>
            <h2 className="font-semibold flex items-center gap-2" style={{ color: 'var(--color-text)' }}>
              {event.verified ? <><span style={{ color: 'var(--color-green)' }}>✓</span> Verified event</> : 'Get the Verified badge'}
            </h2>
            <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-muted)' }}>
              {event.verified
                ? 'Ventry has confirmed your venue booking for this date. Buyers see the Verified badge on your event.'
                : 'The badge needs written proof of your venue booking and a venue contact Ventry can call to confirm it. Private or residential venues can list, but don\u2019t carry the badge.'}
            </p>
          </div>
          {!event.verified && (
            <>
              <p className="text-sm" style={{ color: event.venue_proof_url ? 'var(--color-green)' : 'var(--color-text-muted)' }}>
                {event.venue_proof_url ? '✓ Venue proof uploaded' : '○ No venue proof uploaded yet.'}
              </p>
              <label className="inline-flex items-center gap-2 text-sm font-medium cursor-pointer self-start" style={{ color: 'var(--color-purple-light)' }}>
                <Upload size={14} />
                {uploadingProof ? 'Uploading…' : event.venue_proof_url ? 'Replace venue proof' : 'Upload venue proof'}
                <input type="file" className="sr-only" accept=".pdf,image/*" disabled={uploadingProof}
                  onChange={e => { const f = e.target.files?.[0]; if (f) void uploadVenueProof(f); e.target.value = ''; }} />
              </label>
              <p className="text-xs" style={{ color: 'var(--color-text-dim)' }}>
                A signed venue agreement, an invoice or receipt from the venue, or the venue&apos;s written confirmation, naming the venue, the event and the date. A photo of the building isn&apos;t accepted.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input label="Venue contact name" value={contactName} onChange={e => setContactName(e.target.value)} placeholder="e.g. Bookings manager" />
                <Input label="Venue contact phone" type="tel" value={contactPhone} onChange={e => setContactPhone(e.target.value)} placeholder="+234 …" />
              </div>
              <Button size="sm" className="self-start" disabled={savingContact} onClick={handleSaveContact}>
                {savingContact ? 'Saving…' : 'Save venue contact'}
              </Button>
            </>
          )}
        </div>
      )}

      {/* Refund policy */}
      <div className="rounded-xl border p-5 flex flex-col gap-4"
        style={{ backgroundColor: 'var(--color-surface)', borderColor: event.refund_policy ? 'var(--color-border)' : 'var(--color-amber)' }}>
        <div>
          <h2 className="font-semibold" style={{ color: 'var(--color-text)' }}>Refund Policy</h2>
          <p className="text-xs mt-0.5" style={{ color: event.refund_policy ? 'var(--color-text-muted)' : 'var(--color-amber)' }}>
            {event.refund_policy
              ? `Published${event.refund_policy_set_at ? ` on ${new Date(event.refund_policy_set_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}. Shown on your event page and at checkout.`
              : 'Not set yet. Buyers currently only see Ventry\u2019s minimum standards. Answer the five questions to publish your policy.'}
          </p>
        </div>
        <RefundPolicyFields
          value={policyValue}
          onChange={setPolicyDraft}
          organizerName={displayName}
          confirmed={policyConfirmed}
          onConfirmedChange={setPolicyConfirmed}
          lockedReason={hasSales && event.refund_policy ? 'Tickets have been sold under this policy, so it is locked. Contact support if something needs correcting.' : null}
        />
        {!(hasSales && event.refund_policy) && (
          <Button size="sm" disabled={savingPolicy || !policyConfirmed} onClick={handleSavePolicy} className="self-start">
            {savingPolicy ? 'Saving…' : event.refund_policy ? 'Update refund policy' : 'Publish refund policy'}
          </Button>
        )}
      </div>

      {/* QR code */}
      <div className="rounded-xl border p-5 flex flex-col gap-3"
        style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
        <h2 className="font-semibold" style={{ color: 'var(--color-text)' }}>Event QR Code</h2>
        {(event.status === 'under_review' || event.status === 'rejected') && (
          <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
            Your event page opens for the public once it&apos;s approved. Until then this link won&apos;t work for buyers.
          </p>
        )}
        <EventQRCode
          url={`${typeof window !== 'undefined' ? window.location.origin : ''}/${event.slug || `events/${event.id}`}`}
          eventName={event.event_name}
        />
      </div>

      {/* Attendee download */}
      <div className="rounded-xl border p-5 flex items-center justify-between gap-4"
        style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
        <div>
          <h2 className="font-semibold" style={{ color: 'var(--color-text)' }}>Attendee List</h2>
          <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-muted)' }}>
            Download a CSV of all buyers including name, tier, quantity, date, and marketing consent.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={downloadLoading || totalSold === 0}
          onClick={handleDownload}
        >
          <Download size={13} />
          {downloadLoading ? 'Generating…' : 'Download CSV'}
        </Button>
      </div>

      {/* Affiliates */}
      <div className="rounded-xl border p-5 flex flex-col gap-4"
        style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
        <div>
          <h2 className="font-semibold flex items-center gap-2" style={{ color: 'var(--color-text)' }}>
            <Users size={16} />Affiliates
          </h2>
          <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-muted)' }}>
            Give a marketer a named tracking link for this event. You'll see clicks and completed purchases per affiliate — never buyer details.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row gap-2">
          <div className="flex-1">
            <Input
              value={newAffiliateName}
              onChange={e => setNewAffiliateName(e.target.value)}
              placeholder="e.g. Tunde or ABC Promotions"
            />
          </div>
          <Button size="sm" disabled={addingAffiliate || !newAffiliateName.trim()} onClick={handleAddAffiliate}>
            <Plus size={13} />Add Affiliate
          </Button>
        </div>

        {affiliates.length === 0 ? (
          <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>No affiliates yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left border-b" style={{ borderColor: 'var(--color-border)' }}>
                  <th className="py-2 pr-3 font-medium" style={{ color: 'var(--color-text-dim)' }}>Name</th>
                  <th className="py-2 pr-3 font-medium" style={{ color: 'var(--color-text-dim)' }}>Link</th>
                  <th className="py-2 pr-3 font-medium text-right" style={{ color: 'var(--color-text-dim)' }}>Clicks</th>
                  <th className="py-2 pl-3 font-medium text-right" style={{ color: 'var(--color-text-dim)' }}>Purchases</th>
                </tr>
              </thead>
              <tbody>
                {affiliates.map(a => (
                  <tr key={a.id} className="border-b last:border-0" style={{ borderColor: 'var(--color-border)' }}>
                    <td className="py-2.5 pr-3 whitespace-nowrap" style={{ color: 'var(--color-text)' }}>{a.name}</td>
                    <td className="py-2.5 pr-3">
                      <button
                        type="button"
                        onClick={() => handleCopyAffiliateLink(a.link)}
                        className="inline-flex items-center gap-1.5 max-w-[220px] sm:max-w-xs"
                        style={{ color: 'var(--color-purple-light)' }}
                      >
                        <Copy size={12} className="flex-shrink-0" />
                        <span className="truncate">{a.link}</span>
                      </button>
                    </td>
                    <td className="py-2.5 pr-3 text-right" style={{ color: 'var(--color-text)' }}>{a.clicks.toLocaleString()}</td>
                    <td className="py-2.5 pl-3 text-right font-medium" style={{ color: 'var(--color-text)' }}>{a.buys.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Warning if no sales yet */}
      {totalSold === 0 && (
        <div className="flex items-start gap-3 rounded-xl border px-4 py-3 text-sm"
          style={{ borderColor: '#f59e0b30', backgroundColor: '#f59e0b10', color: 'var(--color-amber)' }}>
          <AlertTriangle size={15} className="flex-shrink-0 mt-0.5" />
          No tickets sold yet — the attendee download will be available once sales begin.
        </div>
      )}

      {/* Link to public event page */}
      <div className="pb-4">
        <div className="flex flex-wrap items-center gap-3">
          <a
            href={`/${event.slug || `events/${event.id}`}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-sm"
            style={{ color: 'var(--color-purple-light)' }}
          >
            <Ticket size={14} />View public event page
          </a>
          <button
            type="button"
            onClick={handleCopyLink}
            className="inline-flex items-center gap-1.5 text-sm"
            style={{ color: 'var(--color-text-muted)' }}
          >
            <Copy size={14} />Copy ticket link
          </button>
        </div>
      </div>
      {/* Cancel (061): once tickets have sold an event can't be deleted, only
          cancelled through Ventry, which runs the normal refund process. */}
      {event.status === 'approved' && hasSales && (
        <div className="rounded-xl border p-5 flex flex-col gap-3"
          style={{ backgroundColor: 'var(--color-surface)', borderColor: event.cancel_requested_at ? '#f59e0b55' : '#ef444433' }}>
          <h2 className="font-semibold" style={{ color: 'var(--color-text)' }}>Cancel this event</h2>
          {event.cancel_requested_at ? (
            <>
              <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
                You asked Ventry to cancel this event on {new Date(event.cancel_requested_at).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' })}.
                Ticket sales are paused while we review it. If we cancel it, every buyer is refunded through the normal refund process and you&apos;ll be emailed.
              </p>
              {event.cancel_request_reason && (
                <p className="text-xs" style={{ color: 'var(--color-text-dim)' }}>Your reason: {event.cancel_request_reason}</p>
              )}
              <div>
                <Button size="sm" variant="outline" disabled={cancelBusy} onClick={handleWithdrawCancel}>
                  {cancelBusy ? 'Working…' : 'Withdraw request and resume sales'}
                </Button>
              </div>
            </>
          ) : cancelOpen ? (
            <>
              <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
                Tickets have been sold, so this event can&apos;t be deleted. Ventry will review your request and, if it&apos;s cancelled,
                refund buyers through the normal refund process (Organiser Terms §10). Ticket sales pause as soon as you send this.
              </p>
              <Textarea label="Why is the event being cancelled?" value={cancelReason} onChange={e => setCancelReason(e.target.value)} rows={3}
                placeholder="e.g. The venue withdrew and we can't find another for this date" />
              <div className="flex gap-2 flex-wrap">
                <Button size="sm" variant="danger" disabled={cancelBusy || cancelReason.trim().length < 10} onClick={handleCancelRequest}>
                  {cancelBusy ? 'Sending…' : 'Send cancellation request'}
                </Button>
                <Button size="sm" variant="outline" disabled={cancelBusy} onClick={() => setCancelOpen(false)}>Keep the event</Button>
              </div>
            </>
          ) : (
            <>
              <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
                Tickets have been sold, so this event can&apos;t be deleted. If it can&apos;t go ahead, ask Ventry to cancel it and buyers are refunded through the normal process.
              </p>
              <div>
                <Button size="sm" variant="outline" onClick={() => setCancelOpen(true)} style={{ color: 'var(--color-red)' }}>
                  Request cancellation
                </Button>
              </div>
            </>
          )}
        </div>
      )}
      {previewing && previewEvent && <EventPreview event={previewEvent} onClose={() => setPreviewing(false)} />}
    </div>
  );
}
