/**
 * save-customer-push-token
 *
 * Bind/rotate the FCM token for the authenticated customer.
 * Requires device_id matching customer_active_devices (claim-device first).
 * Stale devices cannot reclaim via token refresh.
 *
 * client_capabilities: always replaced from the request body (missing → []).
 * Never merge/append stale capabilities from a prior OTA.
 */
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.2";
import { isRawApnsDeviceToken } from "../_shared/customerNotificationPush.ts";
import { normalizeOtaAdoptionTelemetry } from "../_shared/otaAdoptionTelemetry.ts";
import { normalizeCapabilityList } from "../_shared/scheduledDepartureAckCapabilitySSOT.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

interface SaveTokenRequest {
  token: string;
  platform: string;
  device_id?: string;
  installation_id?: string;
  /** Login takeover: claim device then bind. Refresh omits / sets false. */
  claim?: boolean;
  app_version?: unknown;
  client_capabilities?: unknown;
  capabilities?: unknown;
  /** Currently LOADED Updates.updateId (not downloaded/available). Optional for older apps. */
  loaded_update_id?: unknown;
  update_is_embedded?: unknown;
  runtime_version?: unknown;
}

export async function handleSaveCustomerPushToken(
  req: Request,
  createSupabase: () => SupabaseClient,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabase = createSupabase();

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return json({ error: "Unauthorized" }, 401);
    }

    const jwt = authHeader.replace("Bearer ", "");
    const { data: userData, error: authError } = await supabase.auth.getUser(
      jwt,
    );

    if (authError || !userData?.user) {
      return json({ error: "Unauthorized" }, 401);
    }

    const body = (await req.json()) as SaveTokenRequest;
    if (!body.token || !body.platform) {
      return json({ error: "Missing token or platform" }, 400);
    }
    if (!["ios", "android"].includes(body.platform)) {
      return json({ error: "Invalid platform" }, 400);
    }
    // Sends go through FCM HTTP v1, which only accepts FCM registration tokens.
    // Rejected before any write so the customer's current token is not wiped.
    if (typeof body.token === "string" && isRawApnsDeviceToken(body.token)) {
      return json(
        {
          error: "RAW_APNS_TOKEN_REJECTED",
          message: "Expected an FCM registration token, not a raw APNs device token",
        },
        400,
      );
    }

    const deviceId = String(body.device_id ?? body.installation_id ?? "").trim();
    if (!deviceId || deviceId.length < 8) {
      return json({ error: "device_id required" }, 400);
    }

    const userId = userData.user.id;
    const now = new Date().toISOString();
    const wantClaim = body.claim === true;
    // Never infer capabilities from app_version — only the loaded update's list.
    // Missing body → [] so rollback OTAs clear previously registered capabilities.
    const clientCapabilities = normalizeCapabilityList(
      body.client_capabilities ?? body.capabilities,
    );
    const appVersion =
      typeof body.app_version === "string" && body.app_version.trim()
        ? body.app_version.trim()
        : null;

    const { data: active } = await supabase
      .from("customer_active_devices")
      .select("device_id")
      .eq("user_id", userId)
      .maybeSingle();

    const deviceCapabilityPatch = {
      client_capabilities: clientCapabilities,
      client_capabilities_updated_at: now,
      // Always replaced (missing → null). Telemetry only; never forces OTA reload.
      ...normalizeOtaAdoptionTelemetry(
        body as unknown as Record<string, unknown>,
        now,
      ),
      ...(appVersion ? { app_version: appVersion } : {}),
    };

    if (wantClaim || !active?.device_id) {
      const { error: claimErr } = await supabase
        .from("customer_active_devices")
        .upsert(
          {
            user_id: userId,
            device_id: deviceId,
            platform: body.platform,
            claimed_at: now,
            last_seen_at: now,
            updated_at: now,
            ...deviceCapabilityPatch,
          },
          { onConflict: "user_id" },
        );
      if (claimErr) {
        console.error("[save-customer-push-token] claim failed", claimErr);
        return json({ error: "Failed to claim device" }, 500);
      }
    } else if (active.device_id !== deviceId) {
      return json(
        {
          error: "DEVICE_REPLACED",
          message: "This device is no longer the active Customer session",
          active_device_id: active.device_id,
        },
        409,
      );
    } else {
      await supabase
        .from("customer_active_devices")
        .update({
          last_seen_at: now,
          updated_at: now,
          platform: body.platform,
          ...deviceCapabilityPatch,
        })
        .eq("user_id", userId);
    }

    // Sole selectable token: wipe every other token for this user, then upsert.
    const { error: cleanupError } = await supabase
      .from("customer_push_tokens")
      .delete()
      .eq("user_id", userId)
      .neq("token", body.token);
    if (cleanupError) {
      console.warn(
        "[save-customer-push-token] sibling cleanup failed",
        cleanupError,
      );
    }

    // A token already registered to another account may only move here when
    // that account's active device is this same physical device (re-login).
    const { data: tokenOwner, error: ownerError } = await supabase
      .from("customer_push_tokens")
      .select("user_id")
      .eq("token", body.token)
      .maybeSingle();
    if (ownerError) {
      console.error("[save-customer-push-token] owner lookup failed", ownerError);
      return json({ error: "Failed to save token" }, 500);
    }
    if (tokenOwner && tokenOwner.user_id && tokenOwner.user_id !== userId) {
      const { data: ownerDevice } = await supabase
        .from("customer_active_devices")
        .select("device_id")
        .eq("user_id", tokenOwner.user_id)
        .maybeSingle();
      if (!ownerDevice || ownerDevice.device_id !== deviceId) {
        return json(
          { error: "TOKEN_OWNED_BY_OTHER_ACCOUNT", message: "This notification token belongs to another account" },
          409,
        );
      }
    }

    const { error: upsertError } = await supabase
      .from("customer_push_tokens")
      .upsert(
        {
          user_id: userId,
          app_type: "customer",
          platform: body.platform,
          token: body.token,
          updated_at: now,
        },
        { onConflict: "token" },
      );

    if (upsertError) {
      console.error("[save-customer-push-token] upsert failed", upsertError);
      return json({ error: "Failed to save token" }, 500);
    }

    // Concurrent claim race: another device may have inserted a sibling after cleanup.
    await supabase
      .from("customer_push_tokens")
      .delete()
      .eq("user_id", userId)
      .neq("token", body.token);

    console.log(
      `[save-customer-push-token] ok user=${userId} claim=${wantClaim} device=${deviceId.slice(0, 8)}… caps=${clientCapabilities.length}`,
    );

    // Echo the replaced capability set so clients only mark capability sync
    // complete after authoritative persistence (legacy {success:true} alone is insufficient).
    return json({
      success: true,
      device_id: deviceId,
      client_capabilities: clientCapabilities,
    });
  } catch (error) {
    console.error("[save-customer-push-token] exception", error);
    return json({ error: "Internal server error" }, 500);
  }
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
