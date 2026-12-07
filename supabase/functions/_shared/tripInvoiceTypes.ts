/**
 * Customer trip invoice payload types (recovered for Slice A tip-window capture deps).
 */

import type { BrandingSettings, CompanyInfo } from "./companyBranding.ts";

export type InvoiceLineItem = {
  index: number;
  description: string;
  date: string;
  qty: number;
  unitPricePence: number;
  amountPence: number;
  includeInSubtotal?: boolean;
};

export type TripInvoicePayload = {
  invoiceNo: string;
  tripId: string;
  tripUuid: string;
  invoiceDate: string;
  paymentMethod: string;
  currency: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  pickupAddress: string;
  dropoffAddress: string;
  pickupAt: string;
  dropoffAt: string;
  driverName: string;
  vehicleRegistration: string;
  intermediateStops: string[];
  lineItems: InvoiceLineItem[];
  subtotalPence: number;
  taxPence: number;
  taxRatePercent: number;
  totalPaidPence: number;
  originalPaidPence: number;
  refundAmountPence: number;
  netPaidAfterRefundPence: number;
  refundStatus: string | null;
  refundedAt: string | null;
  providerRefundId: string | null;
  company: CompanyInfo;
  branding: BrandingSettings;
};

/**
 * Actions accepted by the customer invoice service
 * (customer-trip-invoice/lib/tripInvoiceService.ts) and trip-invoice-process.
 * "resend" is normalised to "resend_email"; "auto" / "generate" are the
 * auto-gated store-PDF paths (never email).
 */
export type TripInvoiceAction =
  | "auto"
  | "generate"
  | "generate_only"
  | "regenerate"
  | "view"
  | "download"
  | "resend"
  | "resend_email"
  | "send_email";

/** Dual snake/camel response contract kept for existing external consumers. */
export type TripInvoiceResponse = {
  success: boolean;
  ok?: boolean;
  trip_id?: string;
  bookingId?: string;
  invoice_no?: string;
  invoiceNo?: string;
  invoice_pdf_url?: string;
  pdf_url?: string;
  pdfUrl?: string;
  html_url?: string;
  htmlUrl?: string;
  invoice_generated_at?: string;
  invoiceGeneratedAt?: string;
  invoice_email_status?: string;
  invoiceEmailStatus?: string;
  invoice_email_sent_at?: string;
  invoiceEmailSentAt?: string;
  payment_method?: string;
  paymentMethod?: string;
  total_paid_pence?: number;
  totalPaid?: number;
  skipped?: boolean;
  emailed?: boolean;
  message?: string;
  error?: string;
  stage?: string;
};
