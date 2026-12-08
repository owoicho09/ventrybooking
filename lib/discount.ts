/**
 * Discount codes (065): the maths shared by checkout (browser preview) and the
 * server (what is actually charged), so the two can never disagree.
 *
 * The organiser funds the discount. A discounted ticket's price is simply a
 * lower ticket price: Ventry's fee is then worked out on that price as usual.
 */

export type DiscountKind = 'percent' | 'amount';

export interface DiscountRule {
  kind: DiscountKind;
  value: number;
  /** null = every paid tier on the event. */
  tierIds: string[] | null;
}

/** A discounted ticket never drops below this (payments need a real amount). */
export const MIN_DISCOUNTED_PRICE = 100;
export const MAX_PERCENT = 95;
export const DISCOUNT_CODE_MIN = 4;
export const DISCOUNT_CODE_MAX = 16;

/** Case- and space-insensitive: "summer 20" and "SUMMER20" are the same code. */
export function normalizeDiscountCode(raw: unknown): string {
  return String(raw ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

export function discountCodeProblem(code: string): string | null {
  if (!new RegExp(`^[A-Z0-9]{${DISCOUNT_CODE_MIN},${DISCOUNT_CODE_MAX}}$`).test(code)) {
    return `Codes are ${DISCOUNT_CODE_MIN}–${DISCOUNT_CODE_MAX} letters or numbers`;
  }
  return null;
}

export function discountAppliesToTier(rule: Pick<DiscountRule, 'tierIds'>, tierId: string): boolean {
  return !rule.tierIds || rule.tierIds.length === 0 || rule.tierIds.includes(tierId);
}

/**
 * Whole naira taken off ONE ticket at this price. Free tickets get nothing,
 * and the discounted price never goes below MIN_DISCOUNTED_PRICE.
 */
export function discountPerTicket(price: number, rule: Pick<DiscountRule, 'kind' | 'value'>): number {
  if (!(price > MIN_DISCOUNTED_PRICE)) return 0;
  const raw = rule.kind === 'percent'
    ? Math.round((price * Math.min(Math.max(rule.value, 0), MAX_PERCENT)) / 100)
    : Math.round(Math.max(rule.value, 0));
  return Math.max(0, Math.min(raw, price - MIN_DISCOUNTED_PRICE));
}

/** Short label for buyers and organisers: "20% off" / "₦2,000 off". */
export function discountLabel(rule: Pick<DiscountRule, 'kind' | 'value'>): string {
  return rule.kind === 'percent'
    ? `${rule.value}% off`
    : `₦${Math.round(rule.value).toLocaleString('en-NG')} off`;
}
