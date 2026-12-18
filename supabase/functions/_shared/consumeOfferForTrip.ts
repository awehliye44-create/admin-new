/**
 * Atomic campaign offer redemption — wraps public.consume_offer_for_trip.
 * Never stamp a discounted global_offer trip without a successful consume.
 */
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.2";

export async function consumeOfferForTrip(
  admin: SupabaseClient,
  input: {
    offerId: string;
    tripId: string;
    customerId: string | null;
    userId: string | null;
    serviceAreaId: string | null;
    discountPence: number;
    originalFarePence: number;
    finalFarePence: number;
    currency?: string | null;
  },
): Promise<boolean> {
  const { data, error } = await admin.rpc("consume_offer_for_trip", {
    p_offer_id: input.offerId,
    p_trip_id: input.tripId,
    p_customer_id: input.customerId,
    p_user_id: input.userId,
    p_service_area_id: input.serviceAreaId,
    p_discount_pence: Math.max(0, Math.floor(Number(input.discountPence) || 0)),
    p_original_fare_pence: Math.max(0, Math.floor(Number(input.originalFarePence) || 0)),
    p_final_fare_pence: Math.max(0, Math.floor(Number(input.finalFarePence) || 0)),
    p_currency: String(input.currency || "GBP").toUpperCase(),
  });
  if (error) {
    console.error("[consumeOfferForTrip] rpc failed", error.message);
    return false;
  }
  return data === true;
}
