import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { bearerToken } from "../_shared/edgeAuth.ts";
import {
  recordMapboxTokenIssue,
  type MapboxTokenCallerKind,
} from "../_shared/mapboxUsageAttribution.ts";

/**
 * Issues a Mapbox **public** pk.* token for browser maps / guest booking search.
 *
 * Security (Sprint B):
 * - `platform=web`: only `MAPBOX_WEB_TOKEN` (never native `MAPBOX_PUBLIC_TOKEN` fallback).
 *   Allowed for public booking when Origin is allowlisted OR Authorization is present
 *   (anon / user / service) — preserves onecab.net / premium guest booking.
 * - `platform=ios|android`: requires a verified user JWT. Native apps must prefer
 *   baked `EXPO_PUBLIC_MAPBOX_*` tokens; this endpoint must not mint native tokens
 *   to anonymous scrapers.
 *
 * verify_jwt remains false at the gateway so guest web booking can call with the
 * publishable anon key; application-level checks below enforce the rules.
 */

type Platform = "web" | "ios" | "android";

const WEB_ALLOWED_ORIGINS = new Set([
  "https://onecab.net",
  "https://www.onecab.net",
  "https://onecab-premium-ride.lovable.app",
  "https://adminonecab.net",
  "https://www.adminonecab.net",
  "https://co.onecab.net",
  "https://www.co.onecab.net",
]);

const WEB_ALLOWED_ORIGIN_SUFFIXES = [
  ".lovable.app",
  ".lovableproject.com",
];

function corsHeadersFor(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  const allow = isAllowedWebOrigin(origin) ? origin : "https://onecab.net";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };
}

function isAllowedWebOrigin(origin: string): boolean {
  if (!origin) return false;
  if (WEB_ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const host = new URL(origin).hostname;
    if (host === "localhost" || host === "127.0.0.1") return true;
    return WEB_ALLOWED_ORIGIN_SUFFIXES.some((suffix) => host.endsWith(suffix));
  } catch {
    return false;
  }
}

function isServiceOrAnonBearer(token: string | null): boolean {
  if (!token) return false;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const anon = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  return token === service || token === anon;
}

async function resolveCallerKind(req: Request): Promise<MapboxTokenCallerKind> {
  const token = bearerToken(req);
  if (!token) return "anonymous";
  if (isServiceOrAnonBearer(token)) {
    const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    return token === service ? "service" : "anon";
  }
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  if (!supabaseUrl || !anonKey) return "anonymous";
  try {
    const authClient = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
    const { data, error } = await authClient.auth.getUser(token);
    if (!error && data.user?.id) return "user";
  } catch {
    /* treat as anonymous */
  }
  return "anonymous";
}

function pickWebToken(): { token: string | null; source: string } {
  const web = Deno.env.get("MAPBOX_WEB_TOKEN") || null;
  // Intentionally never fall back to MAPBOX_PUBLIC_TOKEN for web.
  if (web) return { token: web, source: "MAPBOX_WEB_TOKEN" };
  return { token: null, source: "" };
}

function pickNativeToken(): { token: string | null; source: string } {
  const native = Deno.env.get("MAPBOX_PUBLIC_TOKEN") || null;
  if (native) return { token: native, source: "MAPBOX_PUBLIC_TOKEN" };
  return { token: null, source: "" };
}

serve(async (req) => {
  const cors = corsHeadersFor(req);
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: cors });
  }

  try {
    let platform: Platform = "web";
    let workflow = "unspecified";
    if (req.method === "POST") {
      try {
        const body = await req.json();
        const p = String(body?.platform || "").toLowerCase();
        if (p === "ios" || p === "android" || p === "web") platform = p;
        const w = String(body?.workflow || "").trim();
        if (w) workflow = w.slice(0, 64);
      } catch {
        /* default to web */
      }
    }

    const origin = req.headers.get("origin") ?? "";
    const callerKind = await resolveCallerKind(req);

    if (platform === "web") {
      const originOk = isAllowedWebOrigin(origin);
      const credentialOk = callerKind === "anon" || callerKind === "user" ||
        callerKind === "service";
      if (!originOk && !credentialOk) {
        recordMapboxTokenIssue({
          platform,
          workflow,
          callerKind,
          allowed: false,
          reason: "web_origin_or_auth_required",
        });
        return new Response(
          JSON.stringify({
            error: "Mapbox web token requires an allowed Origin or Authorization",
            platform,
          }),
          { status: 401, headers: { ...cors, "Content-Type": "application/json" } },
        );
      }

      const { token, source } = pickWebToken();
      if (!token) {
        return new Response(
          JSON.stringify({
            error: "Mapbox token not configured",
            platform,
            expected: "MAPBOX_WEB_TOKEN",
          }),
          { status: 500, headers: { ...cors, "Content-Type": "application/json" } },
        );
      }

      recordMapboxTokenIssue({
        platform,
        workflow,
        callerKind,
        allowed: true,
        reason: originOk ? "web_origin" : "web_credential",
        source,
      });
      return new Response(JSON.stringify({ token, platform }), {
        status: 200,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    // Native platforms: verified user only (no open mint of native pk tokens).
    if (callerKind !== "user" && callerKind !== "service") {
      recordMapboxTokenIssue({
        platform,
        workflow,
        callerKind,
        allowed: false,
        reason: "native_user_required",
      });
      return new Response(
        JSON.stringify({
          error:
            "Native Mapbox tokens require a signed-in session. Prefer the app-baked public token.",
          platform,
        }),
        { status: 401, headers: { ...cors, "Content-Type": "application/json" } },
      );
    }

    const { token, source } = pickNativeToken();
    if (!token) {
      return new Response(
        JSON.stringify({
          error: "Mapbox token not configured",
          platform,
          expected: "MAPBOX_PUBLIC_TOKEN",
        }),
        { status: 500, headers: { ...cors, "Content-Type": "application/json" } },
      );
    }

    recordMapboxTokenIssue({
      platform,
      workflow,
      callerKind,
      allowed: true,
      reason: "native_authenticated",
      source,
    });
    return new Response(JSON.stringify({ token, platform }), {
      status: 200,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }
});
