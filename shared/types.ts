export type Role = "customer" | "worker" | "admin";
export type VerificationStatus = "none" | "pending" | "verified" | "rejected";
export type DocReviewStatus = "pending" | "approved" | "rejected";
export type JobStatus =
  | "searching"
  | "negotiating"
  | "accepted"
  | "arrived"
  | "in_progress"
  | "completed"
  | "paid"
  | "cancelled"
  | "unmatched";
/** Customers always pay through QuickFix, which holds the money and releases the technician's share to their wallet. */
export type PaymentMethod = "platform";

export interface LatLng {
  lat: number;
  lng: number;
}

export interface User {
  id: string;
  phone: string;
  /** Admins sign in with an email + password instead of a phone number. */
  email?: string;
  full_name: string;
  role: Role;
  is_phone_verified: boolean;
  created_at: number;
  /** Server-only login secret: salted scrypt hash of the account's permanent code. Never sent to clients. */
  code_salt?: string;
  code_hash?: string;
  fail_count?: number;
  locked_until?: number;
  /** Fingerprint of the ADMIN_PASSWORD the account was last seeded with, so changing the env var rotates it. */
  seed_fp?: string;
  /** Set on admins created from the dashboard: the admin who added them. Only these can be removed there. */
  added_by?: string;
  /** Customers: money held in their QuickFix account (simulated deposits). */
  wallet_balance?: number;
  /** Customers: running totals, so the profile never has to scan history. */
  trips?: number;
  spent?: number;
}

export interface ChatMessage {
  id: string;
  from: "customer" | "worker";
  text: string;
  at: number;
}

export interface Skill {
  id: string;
  name: string;
  icon: string;
  base_price: number;
  blurb: string;
}

export interface WorkerDoc {
  id: string;
  type: string;
  label: string;
  review_status: DocReviewStatus;
  rejection_reason?: string;
  submitted_at: number;
}

export interface Worker {
  user_id: string;
  bio: string;
  years_experience: number;
  national_id_number: string;
  skill_ids: string[];
  base_district: string;
  verification_status: VerificationStatus;
  rejection_reason?: string;
  applied_at?: number;
  verified_at?: number;
  is_available: boolean;
  wallet_balance: number;
  average_rating: number;
  total_ratings: number;
  total_jobs_completed: number;
  /** Running totals, kept up to date as jobs are paid and money is withdrawn. */
  total_earned: number;
  total_commission: number;
  jobs_paid: number;
  total_withdrawn: number;
  /** Today's earnings (UTC day); resets itself when the day changes. */
  today?: { day: string; earnings: number; commission: number; jobs: number };
  docs: WorkerDoc[];
  next_of_kin?: NextOfKin;
  details?: ApplicationDetails;
}

/** Everything else the technician typed into the application form, kept so admins can review exactly what was submitted. */
export interface ApplicationDetails {
  email: string;
  dob: string;
  address: string;
  province: string;
  city: string;
  service_areas: string;
  skills_text: string;
  rates: string;
  previous_work: string;
}

export interface NextOfKin {
  name: string;
  relationship: string;
  phone: string;
}

export interface Job {
  id: string;
  customer_id: string;
  worker_id?: string;
  skill_id: string;
  description: string;
  address: string;
  location: LatLng;
  status: JobStatus;
  quoted_price: number;
  final_price?: number;
  commission_rate_applied: number;
  /** Technicians who declined this request. Everyone else who is eligible sees it and the first to accept gets it. */
  tried: string[];
  /** When the current search began (reset by "search again"); the request lapses after the search window. */
  search_started_at?: number;
  created_at: number;
  accepted_at?: number;
  arrived_at?: number;
  started_at?: number;
  completed_at?: number;
  cancelled_at?: number;
  cancel_reason?: string;
  /** The latest price proposal while negotiating. The other party can accept it or counter it. */
  proposal?: { price: number; by: "customer" | "worker"; at: number };
  /** Set once both sides agree. Locked: it never changes afterwards (final_price is set to the same value). */
  agreed_price?: number;
  price_agreed_at?: number;
  departed_at?: number;
  worker_start?: LatLng;
  rating?: number;
  review?: string;
  /** The payment, kept on the job itself once it is paid. */
  payment?: Payment;
  /** Chat message counts per side, so job views never need to read the messages themselves. */
  msgs?: { customer: number; worker: number; last_at: number };
}

export interface Payment {
  id: string;
  job_id: string;
  worker_id: string;
  total_amount: number;
  commission_amount: number;
  worker_payout_amount: number;
  payment_method: PaymentMethod;
  transaction_reference: string;
  paid_at: number;
}

export interface WalletTx {
  id: string;
  worker_id: string;
  type: "earning" | "withdrawal";
  amount: number;
  balance_after: number;
  job_id: string;
  description: string;
  created_at: number;
}

export interface JobView {
  id: string;
  status: JobStatus;
  skill: Skill;
  description: string;
  address: string;
  location: LatLng;
  quoted_price: number;
  final_price?: number;
  commission_rate: number;
  created_at: number;
  worker?: {
    id: string;
    name: string;
    rating: number;
    jobs: number;
    location?: LatLng;
    distance_km?: number;
    eta_sec?: number;
    initials: string;
    has_photo: boolean;
  };
  customer?: { name: string };
  payment?: Payment;
  rating?: number;
  cancel_reason?: string;
  /** quoted_price is the starting (minimum) price; proposals can only go up from it. */
  proposal?: { price: number; by: "customer" | "worker" };
  agreed_price?: number;
  /** How many technicians can currently see this request (while searching). */
  notified?: number;
  /** Number of chat messages from the other party (the client compares it with what it has already seen). */
  chat_count: number;
}

export interface OfferView {
  job_id: string;
  skill: Skill;
  description: string;
  address: string;
  location: LatLng;
  distance_km: number;
  eta_sec: number;
  price: number;
  commission_rate: number;
  net_earnings: number;
  expires_at: number;
  customer_first_name: string;
}

/** An admin withdrawing QuickFix's own earnings (its commission). Simulated payout. */
export interface PlatformTx {
  id: string;
  admin_id: string;
  admin_name: string;
  amount: number;
  provider: string;
  phone: string;
  reference: string;
  balance_after: number;
  created_at: number;
}

export interface PlatformEarnings {
  total_commission: number;
  withdrawn: number;
  available: number;
  transactions: PlatformTx[];
}

export interface CustomerTx {
  id: string;
  user_id: string;
  type: "deposit" | "withdrawal" | "payment";
  amount: number;
  balance_after: number;
  job_id?: string;
  description: string;
  created_at: number;
}

export interface CustomerProfile {
  user: { id: string; phone: string; full_name: string };
  joined: number;
  balance: number;
  /** Part of the balance set aside for a job in progress (agreed price, not yet paid). It cannot be withdrawn. */
  held: number;
  trips: number;
  spent: number;
  transactions: CustomerTx[];
}

export interface WalletSummary {
  balance: number;
  total_earned: number;
  total_commission: number;
  jobs_paid: number;
  total_withdrawn: number;
  transactions: WalletTx[];
}
