'use client';

import { useCallback, useEffect, useState } from 'react';
import { Info, Plus, X, Copy, Check, Pencil } from 'lucide-react';
import { useToast } from '@/components/ui/Toast';
import { Switch } from '@/components/organizer/TierGateFields';
import {
  MAX_PERCENT, DISCOUNT_CODE_MAX, discountCodeProblem, discountLabel, discountPerTicket, normalizeDiscountCode,
  type DiscountKind,
} from '@/lib/discount';

interface DiscountCode {
  id: string; code: string; kind: DiscountKind; value: number; tierIds: string[] | null;
  maxUses: number | null; used: number; expiresAt: string | null; active: boolean; createdAt: string;
}
interface TierLite { id: string; name: string; price: number }

const when = (iso: string) => new Date(iso).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
// ISO time -> the Lagos wall-clock value a datetime-local input expects.
const toLagosInput = (iso: string) => new Date(new Date(iso).getTime() + 3_600_000).toISOString().slice(0, 16);
const naira = (n: number) => `₦${Math.round(n).toLocaleString('en-NG')}`;

/**
 * Discount codes for one event (065). Buyers pick their tickets as normal,
 * then type the code at checkout. The organiser funds the discount; Ventry's
 * fee is worked out on the discounted price.
 */
export function DiscountCodesPanel({ eventId, tiers }: { eventId: string; tiers: TierLite[] }) {
  const { toast } = useToast();
  const base = `/api/organizer/events/${eventId}/discounts`;
  const paidTiers = tiers.filter(t => Number(t.price) > 0).sort((a, b) => a.price - b.price);

  const [codes, setCodes] = useState<DiscountCode[] | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  // The code being edited, if any. The form is shared with creating.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // When the list was loaded, to mark codes as expired without reading the clock during render.
  const [now, setNow] = useState(0);

  // New-code form
  const [code, setCode] = useState('');
  const [kind, setKind] = useState<DiscountKind>('percent');
  const [value, setValue] = useState('');
  const [allTiers, setAllTiers] = useState(true);
  const [picked, setPicked] = useState<string[]>([]);
  const [maxUses, setMaxUses] = useState('');
  const [expiresAt, setExpiresAt] = useState('');

  const load = useCallback(() => {
    fetch(base).then(r => r.json()).then(d => { setNow(Date.now()); setCodes(d.success ? d.data : []); }).catch(() => setCodes([]));
  }, [base]);
  useEffect(() => { load(); }, [load]);

  const resetForm = () => {
    setCode(''); setKind('percent'); setValue(''); setAllTiers(true); setPicked([]); setMaxUses(''); setExpiresAt('');
  };
  const closeForm = () => { resetForm(); setCreating(false); setEditingId(null); };

  const startEdit = (c: DiscountCode) => {
    setCreating(false);
    setEditingId(c.id);
    setCode(c.code); setKind(c.kind); setValue(String(c.value));
    setAllTiers(!c.tierIds || c.tierIds.length === 0); setPicked(c.tierIds ?? []);
    setMaxUses(c.maxUses != null ? String(c.maxUses) : '');
    setExpiresAt(c.expiresAt ? toLagosInput(c.expiresAt) : '');
  };
  const editing = codes?.find(c => c.id === editingId) ?? null;

  const tierNames = (ids: string[] | null) =>
    !ids || !ids.length ? 'All paid tickets' : ids.map(id => tiers.find(t => t.id === id)?.name ?? 'Removed ticket').join(', ');

  // Live example on the cheapest ticket the code covers.
  const numericValue = Number(value);
  const exampleTier = (allTiers ? paidTiers : paidTiers.filter(t => picked.includes(t.id)))[0];
  const example = exampleTier && numericValue > 0 ? discountPerTicket(exampleTier.price, { kind, value: numericValue }) : 0;

  const save = async () => {
    const clean = normalizeDiscountCode(code);
    const problem = discountCodeProblem(clean);
    if (problem) { toast(problem, 'error'); return; }
    if (!(numericValue > 0)) { toast('Enter how much the discount is', 'error'); return; }
    if (kind === 'percent' && numericValue > MAX_PERCENT) { toast(`A percentage discount can be at most ${MAX_PERCENT}%`, 'error'); return; }
    if (!allTiers && picked.length === 0) { toast('Pick at least one ticket type, or choose all tickets', 'error'); return; }
    if (editing && maxUses && Number(maxUses) < editing.used) { toast(`This code has already been used ${editing.used} times`, 'error'); return; }
    setBusy(true);
    try {
      const res = await fetch(editing ? `${base}/${editing.id}` : base, {
        method: editing ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: clean, kind, value: numericValue,
          tierIds: allTiers ? null : picked,
          maxUses: maxUses ? Number(maxUses) : null,
          // datetime-local has no zone: read it as Lagos time.
          expiresAt: expiresAt ? new Date(`${expiresAt}:00+01:00`).toISOString() : null,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { toast(d.error || (editing ? 'Could not save the changes' : 'Could not create the discount code'), 'error'); return; }
      if (editing) {
        setCodes(list => list?.map(x => (x.id === editing.id ? d.data : x)) ?? list);
        toast(editing.code !== d.data.code
          ? `Saved. The old code ${editing.code} no longer works; share ${d.data.code} instead.`
          : `${d.data.code} updated.`, 'success');
      } else {
        setCodes(c => [d.data, ...(c ?? [])]);
        toast(`${d.data.code} is live. Share it with your buyers.`, 'success');
      }
      closeForm();
    } finally { setBusy(false); }
  };

  const setActive = async (c: DiscountCode, active: boolean) => {
    setCodes(list => list?.map(x => (x.id === c.id ? { ...x, active } : x)) ?? list);
    const res = await fetch(`${base}/${c.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active }) });
    if (!res.ok) {
      setCodes(list => list?.map(x => (x.id === c.id ? { ...x, active: !active } : x)) ?? list);
      toast('Could not update the code', 'error');
      return;
    }
    toast(active ? `${c.code} is on again` : `${c.code} switched off. Buyers can no longer use it.`, 'success');
  };

  const copy = async (c: DiscountCode) => {
    try {
      await navigator.clipboard.writeText(c.code);
      setCopiedId(c.id);
      setTimeout(() => setCopiedId(x => (x === c.id ? null : x)), 2000);
    } catch { toast('Copy failed', 'error'); }
  };

  const status = (c: DiscountCode) => {
    if (!c.active) return 'Off';
    if (c.expiresAt && now && new Date(c.expiresAt).getTime() <= now) return 'Expired';
    if (c.maxUses != null && c.used >= c.maxUses) return 'Used up';
    return null;
  };

  const inputStyle = { backgroundColor: 'var(--color-surface-2)', borderColor: 'var(--color-border)', color: 'var(--color-text)' };

  const renderForm = () => (
        <div className="rounded-lg border p-4 flex flex-col gap-3" style={{ borderColor: 'var(--color-border)', backgroundColor: 'var(--color-surface-2)' }}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium" style={{ color: 'var(--color-text-muted)' }}>Code</span>
              <input value={code} maxLength={DISCOUNT_CODE_MAX} placeholder="e.g. EARLY20"
                onChange={e => setCode(normalizeDiscountCode(e.target.value))}
                className="rounded-lg border px-3 py-2 text-sm font-mono tracking-wider outline-none" style={inputStyle} />
            </label>
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium" style={{ color: 'var(--color-text-muted)' }}>Discount</span>
              <div className="flex gap-2">
                <div className="inline-flex rounded-lg border overflow-hidden flex-shrink-0" style={{ borderColor: 'var(--color-border)' }}>
                  {(['percent', 'amount'] as const).map(k => (
                    <button key={k} type="button" onClick={() => setKind(k)} aria-pressed={kind === k}
                      className="px-3 py-2 text-sm font-medium"
                      style={{ backgroundColor: kind === k ? 'var(--color-purple)' : 'var(--color-surface)', color: kind === k ? '#fff' : 'var(--color-text-muted)' }}>
                      {k === 'percent' ? '%' : '₦'}
                    </button>
                  ))}
                </div>
                <input type="number" min={1} max={kind === 'percent' ? MAX_PERCENT : undefined} value={value}
                  onChange={e => setValue(e.target.value)} placeholder={kind === 'percent' ? 'e.g. 20' : 'e.g. 2000'}
                  className="flex-1 min-w-0 rounded-lg border px-3 py-2 text-sm outline-none" style={inputStyle} />
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium" style={{ color: 'var(--color-text-muted)' }}>Works on</span>
            <label className="flex items-center gap-2 text-sm" style={{ color: 'var(--color-text)' }}>
              <input type="checkbox" checked={allTiers} onChange={e => setAllTiers(e.target.checked)} />All paid tickets
            </label>
            {!allTiers && (
              <div className="flex flex-wrap gap-2">
                {paidTiers.map(t => {
                  const on = picked.includes(t.id);
                  return (
                    <button key={t.id} type="button" aria-pressed={on}
                      onClick={() => setPicked(p => (on ? p.filter(x => x !== t.id) : [...p, t.id]))}
                      className="rounded-full border px-3 py-1 text-xs"
                      style={{ borderColor: on ? 'var(--color-purple)' : 'var(--color-border)', backgroundColor: on ? 'var(--color-purple)' : 'transparent', color: on ? '#fff' : 'var(--color-text-muted)' }}>
                      {t.name} · {naira(t.price)}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium" style={{ color: 'var(--color-text-muted)' }}>Use limit (optional)</span>
              <input type="number" min={1} value={maxUses} onChange={e => setMaxUses(e.target.value)} placeholder="No limit"
                className="rounded-lg border px-3 py-2 text-sm outline-none" style={inputStyle} />
              <span className="text-[11px]" style={{ color: 'var(--color-text-dim)' }}>Counted in tickets, e.g. 50 = the first 50 tickets.</span>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium" style={{ color: 'var(--color-text-muted)' }}>Expires (optional, Lagos time)</span>
              <input type="datetime-local" value={expiresAt} onChange={e => setExpiresAt(e.target.value)}
                className="rounded-lg border px-3 py-2 text-sm outline-none" style={inputStyle} />
            </label>
          </div>

          {exampleTier && example > 0 && (
            <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
              Example: {exampleTier.name} goes from {naira(exampleTier.price)} to <strong style={{ color: 'var(--color-text)' }}>{naira(exampleTier.price - example)}</strong> before Ventry&apos;s fee.
            </p>
          )}

          {editing && editing.used > 0 && (
            <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
              Changes apply to new checkouts only. The {editing.used} ticket{editing.used === 1 ? '' : 's'} already sold with this code keep the price paid.
            </p>
          )}

          <div className="flex gap-2">
            <button type="button" onClick={save} disabled={busy}
              className="inline-flex items-center gap-1 rounded-lg px-3 py-2 text-sm font-medium disabled:opacity-50"
              style={{ backgroundColor: 'var(--color-purple)', color: '#fff' }}>
              <Check size={14} />{busy ? 'Saving…' : editing ? 'Save changes' : 'Create code'}
            </button>
            <button type="button" onClick={closeForm} disabled={busy}
              className="inline-flex items-center gap-1 rounded-lg border px-3 py-2 text-sm"
              style={{ borderColor: 'var(--color-border)', color: 'var(--color-text-muted)' }}>
              <X size={14} />Cancel
            </button>
          </div>
        </div>
  );


  return (
    <div className="rounded-xl border p-5 flex flex-col gap-4" style={{ backgroundColor: 'var(--color-surface)', borderColor: 'var(--color-border)' }}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-1.5">
            <h2 className="font-semibold" style={{ color: 'var(--color-text)' }}>Discount codes</h2>
            <button type="button" onClick={() => setInfoOpen(o => !o)} aria-expanded={infoOpen} aria-label="How do discount codes work?"
              className="inline-flex items-center justify-center w-5 h-5" style={{ color: infoOpen ? 'var(--color-purple-light)' : 'var(--color-text-dim)' }}>
              <Info size={14} />
            </button>
          </div>
          <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-muted)' }}>
            Give buyers a code that takes money off their tickets at checkout.
          </p>
        </div>
        {!creating && paidTiers.length > 0 && (
          <button type="button" onClick={() => { closeForm(); setCreating(true); }}
            className="inline-flex items-center gap-1 rounded-lg px-3 py-2 text-sm font-medium whitespace-nowrap"
            style={{ backgroundColor: 'var(--color-purple)', color: '#fff' }}>
            <Plus size={14} />New code
          </button>
        )}
      </div>

      {infoOpen && (
        <div className="text-xs leading-relaxed flex flex-col gap-1.5 rounded-md p-3" style={{ backgroundColor: 'var(--color-surface-2)', color: 'var(--color-text-muted)' }}>
          <p>Buyers choose their tickets as usual, then enter your code at checkout. The discount comes off each ticket the code covers.</p>
          <p>You fund the discount: you receive the discounted price, less Ventry&apos;s fee on that price. A ticket never drops below ₦100.</p>
          <p>Set a use limit (counted in tickets) or an expiry date if you like. You can edit a code or switch it off any time; tickets already paid for are never affected.</p>
          <p>Different from promo-code tickets (under &ldquo;Who can buy&rdquo;), which unlock a separate ticket with its own price.</p>
        </div>
      )}

      {paidTiers.length === 0 && (
        <p className="text-xs" style={{ color: 'var(--color-text-dim)' }}>Discounts work on paid tickets. Add a paid ticket type first.</p>
      )}

      {creating && renderForm()}

      {codes === null ? (
        <p className="text-xs" style={{ color: 'var(--color-text-dim)' }}>Loading&hellip;</p>
      ) : codes.length === 0 ? (
        !creating && paidTiers.length > 0 && <p className="text-xs" style={{ color: 'var(--color-text-dim)' }}>No discount codes yet.</p>
      ) : (
        <div className="flex flex-col divide-y rounded-lg border" style={{ borderColor: 'var(--color-border)' }}>
          {codes.map(c => {
            const s = status(c);
            return (
              <div key={c.id} className="flex flex-col gap-3 px-3 py-2.5" style={{ borderColor: 'var(--color-border)' }}>
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-sm tracking-wider" style={{ color: s ? 'var(--color-text-dim)' : 'var(--color-text)', textDecoration: c.active ? 'none' : 'line-through' }}>{c.code}</span>
                    <span className="text-xs font-medium rounded px-1.5 py-0.5" style={{ backgroundColor: 'var(--color-surface-2)', color: 'var(--color-purple-light)' }}>{discountLabel(c)}</span>
                    {s && <span className="text-xs" style={{ color: '#f59e0b' }}>{s}</span>}
                  </div>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-dim)' }}>
                    {tierNames(c.tierIds)} · {c.used}{c.maxUses != null ? ` / ${c.maxUses}` : ''} used
                    {c.expiresAt ? ` · ${now && new Date(c.expiresAt).getTime() <= now ? 'expired' : 'expires'} ${when(c.expiresAt)}` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-2 flex-shrink-0">
                  {c.active && (
                    <button type="button" onClick={() => copy(c)} aria-label={`Copy ${c.code}`}
                      className="inline-flex items-center gap-1 text-xs rounded-md border px-2 py-1"
                      style={{ borderColor: 'var(--color-border)', color: 'var(--color-text)' }}>
                      {copiedId === c.id ? <Check size={12} /> : <Copy size={12} />}{copiedId === c.id ? 'Copied' : 'Copy'}
                    </button>
                  )}
                  {editingId !== c.id && (
                    <button type="button" onClick={() => startEdit(c)} aria-label={`Edit ${c.code}`}
                      className="inline-flex items-center gap-1 text-xs rounded-md border px-2 py-1"
                      style={{ borderColor: 'var(--color-border)', color: 'var(--color-text)' }}>
                      <Pencil size={12} />Edit
                    </button>
                  )}
                  <Switch checked={c.active} onChange={v => setActive(c, v)} label={`${c.code} on or off`} />
                </div>
              </div>
              {editingId === c.id && renderForm()}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
