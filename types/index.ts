export type EventCategory =
  | 'Concert'
  | 'Party'
  | 'Sports'
  | 'Theater'
  | 'Festival'
  | 'Conference'
  | 'Other';

export type EventStatus = 'approved' | 'under_review' | 'completed' | 'draft' | 'rejected';

export type TicketStatus = 'valid' | 'used' | 'cancelled' | 'refunded';

export type OrganizerTier = 'Standard' | 'Trusted' | 'Elite';

export type KYCStatus = 'pending' | 'approved' | 'rejected';

export type PayoutStatus = 'pending' | 'processing' | 'completed';

export type ComplaintType =
  | 'Event Cancelled'
  | 'Fraud'
  | 'Ticket Issue'
  | 'Payment Issue';

export interface Organizer {
  id: string;
  name: string;
  email: string;
  phone: string;
  tier: OrganizerTier;
  verified: boolean;
  memberSince: string;
  member_since?: string;
  eventsHosted: number;
  events_hosted?: number;
  handle?: string | null;
  avatar_url?: string | null;
  kycStatus: KYCStatus;
  submittedAt?: string;
  socials?: { instagram?: string; twitter?: string; tiktok?: string; snapchat?: string; whatsapp?: string };
}

export interface TicketTier {
  id: string;
  name: string;
  price: number;
  /** Optional organiser-provided description (e.g. what the tier includes). */
  description?: string | null;
  available: number;
  sold: number;
  /** Code-gated tier (054): the buyer must enter a promo code to buy it. */
  requiresCode?: boolean;
  /** Tier-level email gate (054); null = any email. The event-wide gate is separate. */
  allowedEmailDomains?: string[] | null;
  /** A working discount code (065) covers this tier; the code itself is never sent. */
  hasDiscount?: boolean;
}

export interface Event {
  id: string;
  slug: string;
  name: string;
  category: EventCategory;
  description: string;
  date: string;
  time: string;
  event_mode?: 'physical' | 'online';
  venue: string;
  address: string;
  city: string;
  landmark?: string | null;
  /** Local government area — always shown, even when the street address is hidden. */
  lga?: string | null;
  /** When a hidden address is released (ISO). */
  addressRevealAt?: string | null;
  location_hidden?: boolean;
  locationHidden?: boolean;
  organizer: Organizer;
  tiers: TicketTier[];
  status: EventStatus;
  badge?: 'few_left' | 'very_few_left' | 'almost_gone' | 'sold_out';
  totalSold: number;
  bannerColor: string;
  banner_url?: string | null;
  headerBannerUrl?: string | null;
  accentColor?: string | null;
  /** Advertise exact tier prices; fees are itemised at checkout (060). */
  priceBeforeFees?: boolean;
  /** Buyer share of Ventry's fee for this event (062); absent = 2%. */
  buyerFeeRate?: number | null;
  /** Non-null while checkout is paused (061); the page stays visible. */
  salesPausedMessage?: string | null;
  /** Venue to be announced: city + LGA only for now (061). */
  venueTba?: boolean;
  /** Up to 3 flyers in display order (061); [0] is banner_url. */
  flyerUrls?: string[];
  /** The organiser's published refund-policy answers (lib/refundPolicy.ts); null until set. */
  refundPolicy?: import('@/lib/refundPolicy').RefundPolicyAnswers | null;
  /** Venue booking confirmed by Ventry for this event (the public Verified badge). Distinct from organizer.verified. */
  verified?: boolean;
  lineup?: { name: string; role: string; liability?: 'headliner' | 'guest' | 'surprise'; photoUrl?: string | null }[];
  allowedEmailDomains?: string[] | null;
}

export interface Ticket {
  id: string;
  eventId: string;
  event: Event;
  tier: TicketTier;
  quantity: number;
  buyerName: string;
  buyerEmail: string;
  totalPaid: number;
  status: TicketStatus;
  purchasedAt: string;
  refundCode: string;
  qrData: string;
  qrDataUrl?: string | null;
  banner_url?: string;
  /** True when the signed-in viewer bought this ticket for a different
   * recipient email — set only by /api/buyer/tickets. */
  purchasedByMe?: boolean;
  /** Event uses the IJGB Homecoming personalised visa ticket design. */
  visaTicket?: boolean;
}

export interface Payout {
  id: string;
  eventId: string;
  eventName: string;
  date: string;
  gross: number;
  fee: number;
  net: number;
  status: PayoutStatus;
  reference: string;
}

export interface Complaint {
  id: string;
  ticketId: string;
  type: ComplaintType;
  buyerName: string;
  buyerEmail: string;
  eventName: string;
  submittedAt: string;
  status: 'open' | 'investigating' | 'resolved' | 'rejected';
  priority: 'high' | 'medium' | 'low';
  notes?: string;
}

export interface EventReview {
  id: string;
  eventId: string;
  organizerId: string;
  rating: number;
  body?: string | null;
  displayName: string;
  createdAt: string;
}

export interface Notification {
  id: string;
  recipientType: 'admin' | 'organizer';
  recipientId: string | null;
  type: string;
  title: string;
  body: string;
  link?: string | null;
  read: boolean;
  createdAt: string;
}

export interface ScanLog {
  id: string;
  ticketId: string;
  attendeeName: string;
  ticketType: string;
  scannedAt: string;
  result: 'success' | 'already_used' | 'invalid';
}

// --- Sanity blog content ---

export interface SanityImageRef {
  asset?: { _ref: string; _type: string };
  hotspot?: { x: number; y: number; height: number; width: number };
  alt?: string;
}

export interface PortableTextBlockLite {
  _type: string;
  _key?: string;
  style?: string;
  children?: { text?: string }[];
  [key: string]: unknown;
}

export interface BlogSlug {
  current: string;
}

export interface BlogAuthor {
  name: string;
  slug?: BlogSlug;
  image?: SanityImageRef;
  bio?: PortableTextBlockLite[];
}

export interface BlogCategory {
  title: string;
  slug?: BlogSlug;
}

export interface BlogPost {
  _id: string;
  title: string;
  slug: BlogSlug;
  mainImage?: SanityImageRef;
  publishedAt: string;
  author?: BlogAuthor;
  body?: PortableTextBlockLite[];
  categories?: BlogCategory[];
}
