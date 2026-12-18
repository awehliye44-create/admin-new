import { sanitizePostgrestFilterValue } from "../_shared/security.ts";
/**
 * ONECAB location search (SSOT) — international, proximity-restricted, cost-optimised.
 *
 * Cost controls (in order — each step can end the request without calling Google):
 *   1. Minimum query length (rollout config).
 *   2. Verified ONECAB landmarks first — exact match short-circuits Google entirely.
 *   3. Shared 14-day result cache keyed by service area + query + language + rounded centre.
 *   4. Places Text Search (New) first (geometry in one RTT), then Autocomplete
 *      Details fill ≤3 missing slots. Never N+1 Details on every prediction.
 *      Never a hard restriction circle. Serviceability is post-select.
 *
 * Country / language / bias radius are derived from the active service area
 * as ranking hints — nothing is hardcoded to one market.
 */

import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { corsHeaders } from "../_shared/corsHeaders.ts";
import {
  geoBoundaryToBbox,
  haversineMetres,
  hasStrongExactLandmarkMatch,
  isInsideOrNearServiceArea,
  LOCATION_SEARCH_MAX_RESULTS,
  LOCATION_SEARCH_MIN_QUERY_LENGTH,
  normalizeCountryCode,
  planProviderLookups,
  type OnecabLocationResult,
  rankLocationSearchResults,
} from "./lib/onecabLocationSearchSSOT.ts";

const PLACES_TEXT_SEARCH = "https://places.googleapis.com/v1/places:searchText";
const PLACES_AUTOCOMPLETE = "https://places.googleapis.com/v1/places:autocomplete";
const PLACES_DETAILS = "https://places.googleapis.com/v1/places";

/** Bias circle only — Google Places (New) circle max is 50 km. */
const MIN_RADIUS_M = 5_000;
const MAX_RADIUS_M = 50_000;
const SEARCH_UNAVAILABLE =
  "Place search is temporarily unavailable. Please try again.";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function googleKey(): string | null {
  return Deno.env.get("GOOGLE_API_KEY") || Deno.env.get("GOOGLE_MAPS_API_KEY") || null;
}

function normaliseQuery(q: string): string {
  return q.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Dynamic search radius from the service area polygon (fallback: 25 km). */
function radiusFromBbox(
  centreLat: number,
  centreLng: number,
  bbox: { minLat: number; maxLat: number; minLng: number; maxLng: number } | null,
): number {
  if (!bbox) return 25_000;
  const corners: [number, number][] = [
    [bbox.minLat, bbox.minLng],
    [bbox.minLat, bbox.maxLng],
    [bbox.maxLat, bbox.minLng],
    [bbox.maxLat, bbox.maxLng],
  ];
  let max = 0;
  for (const [lat, lng] of corners) {
    max = Math.max(max, haversineMetres(centreLat, centreLng, lat, lng));
  }
  // Small pad so edge-of-area addresses still resolve.
  const padded = Math.round(max * 1.15);
  return Math.min(MAX_RADIUS_M, Math.max(MIN_RADIUS_M, padded));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    // ---- Auth: any signed-in ONECAB user may search ------------------------
    const authHeader = req.headers.get("Authorization") ?? "";
    const token = authHeader.replace("Bearer ", "").trim();
    if (!token) return json({ success: false, error: "Unauthorized" }, 401);
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user) return json({ success: false, error: "Unauthorized" }, 401);

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action ?? "search");
    if (action !== "search") return json({ success: false, error: "Unsupported action" }, 400);

    const rawQuery = typeof body?.query === "string" ? body.query : "";
    const serviceAreaId = body?.service_area_id ? String(body.service_area_id) : null;
    const language = typeof body?.language === "string" && body.language.length >= 2
      ? body.language.slice(0, 5)
      : "en";
    const userLat = Number.isFinite(Number(body?.user_latitude ?? body?.lat ?? body?.latitude))
      ? Number(body?.user_latitude ?? body?.lat ?? body?.latitude)
      : null;
    const userLng = Number.isFinite(Number(body?.user_longitude ?? body?.lng ?? body?.longitude))
      ? Number(body?.user_longitude ?? body?.lng ?? body?.longitude)
      : null;
    const sessionToken = typeof body?.session_token === "string" && body.session_token.trim()
      ? body.session_token.trim()
      : undefined;

    // ---- Rollout config ----------------------------------------------------
    const [{ data: rollout }, { data: sa }] = await Promise.all([
      supabase
        .from("location_search_rollout")
        .select("global_enabled, google_places_enabled, enabled_service_area_ids, min_query_length, max_results")
        .eq("id", true)
        .maybeSingle(),
      serviceAreaId
        ? supabase
          .from("service_areas")
          .select("id, region_id, name, country, center_lat, center_lng, geo_boundary")
          .eq("id", serviceAreaId)
          .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    const minLength = LOCATION_SEARCH_MIN_QUERY_LENGTH;
    const limit = Math.min(
      Number(body?.limit) || rollout?.max_results || LOCATION_SEARCH_MAX_RESULTS,
      LOCATION_SEARCH_MAX_RESULTS,
    );
    const query = rawQuery.trim();
    if (query.length < minLength) return json({ success: true, results: [], reason: "query_too_short" });
    if (!serviceAreaId) return json({ success: true, results: [], reason: "missing_service_area" });

    const ssotEnabled = rollout?.global_enabled === true
      || (rollout?.enabled_service_area_ids ?? []).includes(serviceAreaId);
    if (!ssotEnabled) return json({ success: true, results: [], reason: "rollout_disabled" });

    // ---- Service area geography (dynamic, international) -------------------
    if (!sa) return json({ success: true, results: [], reason: "service_area_not_found" });

    let countryCode = normalizeCountryCode(sa.country);
    if (!countryCode && sa.region_id) {
      const { data: region } = await supabase
        .from("regions")
        .select("country_code")
        .eq("id", sa.region_id)
        .maybeSingle();
      countryCode = normalizeCountryCode(region?.country_code ?? null);
    }

    const bbox = geoBoundaryToBbox(sa.geo_boundary);
    const centreLat = sa.center_lat ?? (bbox ? (bbox.minLat + bbox.maxLat) / 2 : null);
    const centreLng = sa.center_lng ?? (bbox ? (bbox.minLng + bbox.maxLng) / 2 : null);
    if (centreLat == null || centreLng == null) {
      return json({ success: true, results: [], reason: "service_area_has_no_centre" });
    }

    const radius = radiusFromBbox(centreLat, centreLng, bbox);
    // Pickup / device coords are the primary bias. SA centre is fallback only.
    const searchLat = userLat ?? centreLat;
    const searchLng = userLng ?? centreLng;

    // ---- 1. Verified ONECAB landmarks (free) -------------------------------
    // When Google is enabled, cap landmark fetch so short ILIKE prefixes cannot
    // fill all `limit` slots and slice away every Google row (P0 empty/poor lists).
    const googleEnabled = rollout?.google_places_enabled !== false;
    const landmarkFetchLimit = googleEnabled ? Math.min(limit, 3) : limit;
    const like = `%${sanitizePostgrestFilterValue(query)}%`;
    const { data: landmarkRows } = await supabase
      .from("onecab_location_landmarks")
      .select("id, canonical_name, alternative_names, category, latitude, longitude, address_description, country_code, region_id, service_area_id, is_verified, search_priority")
      .eq("service_area_id", serviceAreaId)
      .eq("enabled", true)
      .or(`canonical_name.ilike.${like},address_description.ilike.${like}`)
      .limit(landmarkFetchLimit);

    const landmarks: OnecabLocationResult[] = (landmarkRows ?? []).map((l) => {
      const near = isInsideOrNearServiceArea({
        lat: l.latitude,
        lng: l.longitude,
        centreLat: searchLat,
        centreLng: searchLng,
        bbox,
      });
      return {
        id: l.id,
        source: "ONECAB_LANDMARK",
        provider_place_id: null,
        display_name: l.canonical_name,
        short_name: l.canonical_name,
        address_text: l.address_description ?? l.canonical_name,
        latitude: l.latitude,
        longitude: l.longitude,
        category: l.category,
        country_code: normalizeCountryCode(l.country_code),
        region_id: l.region_id,
        service_area_id: l.service_area_id,
        inside_service_area: near.inside,
        distance_from_search_centre_metres: near.distanceMetres,
        is_verified_local_landmark: Boolean(l.is_verified),
        alternative_names: (l.alternative_names ?? []) as string[],
      };
    });

    if (hasStrongExactLandmarkMatch(landmarks, query)) {
      return json({
        success: true,
        results: rankLocationSearchResults(landmarks, query).slice(0, limit),
        source: "landmarks_exact",
      });
    }

    if (!googleEnabled) {
      return json({
        success: true,
        results: rankLocationSearchResults(landmarks, query).slice(0, limit),
        source: "landmarks_only",
      });
    }

    // ---- 2. Cache lookup (free) -------------------------------------------
    const cacheKey = [
      "ac-origin-v3",
      serviceAreaId,
      normaliseQuery(query),
      language,
      searchLat.toFixed(3),
      searchLng.toFixed(3),
      String(radius),
    ].join("|");

    const { data: cached } = await supabase
      .from("location_search_cache")
      .select("id, results, expires_at, hit_count")
      .eq("cache_key", cacheKey)
      .maybeSingle();

    if (cached && new Date(cached.expires_at).getTime() > Date.now()) {
      await supabase
        .from("location_search_cache")
        .update({ hit_count: (cached.hit_count ?? 0) + 1, last_used_at: new Date().toISOString() })
        .eq("id", cached.id);
      const merged = [...landmarks, ...((cached.results ?? []) as OnecabLocationResult[])];
      return json({
        success: true,
        country_code: countryCode,
        service_area_id: serviceAreaId,
        results: rankLocationSearchResults(merged, query).slice(0, limit),
        source: "cache",
      });
    }

    // ---- 3. Google Places (New) Text Search — one billable call ------------
    const key = googleKey();
    if (!key) {
      return json({
        success: true,
        results: rankLocationSearchResults(landmarks, query).slice(0, limit),
        source: "landmarks_only_no_key",
      });
    }

    const toRow = (args: {
      id: string;
      name: string;
      address: string;
      lat: number;
      lng: number;
      category?: string | null;
      distanceMetres?: number | null;
    }): OnecabLocationResult => {
      const distance = args.distanceMetres
        ?? haversineMetres(searchLat, searchLng, args.lat, args.lng);
      return {
        id: args.id,
        source: "GOOGLE_PLACES",
        provider_place_id: args.id,
        display_name: args.name || args.address,
        short_name: args.name || args.address,
        address_text: args.address || args.name,
        latitude: args.lat,
        longitude: args.lng,
        category: args.category ?? null,
        country_code: countryCode,
        region_id: sa.region_id ?? null,
        service_area_id: serviceAreaId,
        inside_service_area: isInsideOrNearServiceArea({
          lat: args.lat,
          lng: args.lng,
          centreLat,
          centreLng,
          bbox,
        }).inside,
        distance_from_search_centre_metres: distance,
        is_verified_local_landmark: false,
      };
    };

    const locationBias = {
      circle: {
        center: { latitude: searchLat, longitude: searchLng },
        radius,
      },
    };
    const origin = { latitude: searchLat, longitude: searchLng };

    let providerErrorStatus: number | null = null;

    /** A slow or failed provider call is a miss, never a crashed request. */
    const providerJson = async (
      label: string,
      run: () => Promise<Response>,
    ): Promise<Record<string, any> | null> => {
      try {
        const res = await run();
        if (!res.ok) {
          providerErrorStatus = res.status;
          console.error(
            `[search-onecab-locations] ${label} HTTP ${res.status}: ${await res.text()}`,
          );
          return null;
        }
        return await res.json();
      } catch (err) {
        providerErrorStatus = 504;
        console.error(
          `[search-onecab-locations] ${label} failed: ${(err as Error).name}: ${(err as Error).message}`,
        );
        return null;
      }
    };

    const fetchPlaceDetails = async (placeId: string) => {
      const url = new URL(`${PLACES_DETAILS}/${encodeURIComponent(placeId)}`);
      url.searchParams.set("languageCode", language);
      if (sessionToken) url.searchParams.set("sessionToken", sessionToken);
      return await providerJson("Place Details", () =>
        fetch(url.toString(), {
          headers: {
            "X-Goog-Api-Key": key,
            "X-Goog-FieldMask":
              "id,displayName,formattedAddress,location,primaryType",
          },
          // Cap Details so Autocomplete fill cannot hang the Edge request.
          signal: AbortSignal.timeout(2500),
        }));
    };

    const mapTextSearchPlaces = (data: { places?: Record<string, any>[] }) => {
      const rows: OnecabLocationResult[] = [];
      for (const p of data?.places ?? []) {
        const lat = Number(p?.location?.latitude);
        const lng = Number(p?.location?.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        const name = String(p?.displayName?.text ?? "").trim();
        const address = String(p?.formattedAddress ?? "").trim();
        if (!name && !address) continue;
        rows.push(toRow({
          id: String(p?.id ?? `${lat},${lng}`),
          name,
          address,
          lat,
          lng,
          category: p?.primaryType ? String(p.primaryType) : null,
        }));
      }
      return rows;
    };

    const callAutocomplete = async (input: string) => {
      const body: Record<string, unknown> = {
        input,
        languageCode: language,
        origin,
        locationBias,
      };
      if (sessionToken) body.sessionToken = sessionToken;
      if (countryCode) body.regionCode = countryCode;
      return await fetch(PLACES_AUTOCOMPLETE, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": key,
          "X-Goog-FieldMask":
            "suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat,suggestions.placePrediction.text,suggestions.placePrediction.distanceMeters,suggestions.placePrediction.types",
        },
        body: JSON.stringify(body),
        // Same latency budget family as Text Search — never unbounded AC wait.
        signal: AbortSignal.timeout(3500),
      });
    };

    const callTextSearch = async (textQuery: string) => {
      const placesBody: Record<string, unknown> = {
        textQuery,
        languageCode: language,
        maxResultCount: limit,
        locationBias,
      };
      if (countryCode) placesBody.regionCode = countryCode;
      return await fetch(PLACES_TEXT_SEARCH, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": key,
          "X-Goog-FieldMask":
            "places.id,places.displayName,places.formattedAddress,places.location,places.primaryType",
        },
        body: JSON.stringify(placesBody),
        signal: AbortSignal.timeout(3500),
      });
    };

    /** Details only for Autocomplete ids missing after Text Search (cap 3). */
    const hydrateAutocompleteSparse = async (
      data: { suggestions?: Array<{ placePrediction?: Record<string, any> }> },
      skipIds: Set<string>,
      maxDetails: number,
    ) => {
      const predictions = (data.suggestions ?? [])
        .map((s) => s.placePrediction)
        .filter((p): p is Record<string, any> => Boolean(p?.placeId))
        .map((p) => ({
          prediction: p,
          placeId: String(p.placeId).replace(/^places\//, ""),
        }))
        .filter((p) => p.placeId && !skipIds.has(p.placeId))
        .slice(0, Math.max(0, maxDetails));

      const detailed = await Promise.all(predictions.map(async ({ prediction, placeId }) => {
        const details = await fetchPlaceDetails(placeId);
        const lat = Number(details?.location?.latitude);
        const lng = Number(details?.location?.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
        const main = String(prediction?.structuredFormat?.mainText?.text ?? "").trim();
        const secondary = String(prediction?.structuredFormat?.secondaryText?.text ?? "").trim();
        const name = String(details?.displayName?.text ?? "").trim() || main;
        const address = String(details?.formattedAddress ?? "").trim() || secondary;
        const distanceFromOrigin = Number.isFinite(Number(prediction?.distanceMeters))
          ? Number(prediction.distanceMeters)
          : null;
        return toRow({
          id: placeId,
          name,
          address,
          lat,
          lng,
          category: details?.primaryType ? String(details.primaryType) : null,
          distanceMetres: distanceFromOrigin,
        });
      }));

      return detailed.filter((row): row is OnecabLocationResult => row != null);
    };

    // Text Search first (geometry in one RTT). Queries containing a digit
    // (postcodes, house numbers) are where Text Search is weakest, so their
    // spaced variant and Autocomplete start at the same time instead of
    // queueing behind it — three serial provider calls outlasted the app's wait.
    const plan = planProviderLookups(query);
    const startedAt = Date.now();
    const runAutocomplete = () =>
      providerJson("Autocomplete", () => callAutocomplete(query));
    const autocompleteEarly = plan.autocompleteInParallel ? runAutocomplete() : null;

    const textLists = await Promise.all(
      plan.textQueries.map(async (textQuery) => {
        const data = await providerJson("Text Search", () => callTextSearch(textQuery));
        return data ? mapTextSearchPlaces(data) : [];
      }),
    );
    const seenIds = new Set<string>();
    let googleResults: OnecabLocationResult[] = textLists.flat().filter((row) => {
      if (seenIds.has(row.id)) return false;
      seenIds.add(row.id);
      return true;
    });
    let via = "text_search";

    // Autocomplete Details fill ONLY when Text Search returned nothing.
    if (googleResults.length === 0) {
      const acData = await (autocompleteEarly ?? runAutocomplete());
      if (acData) {
        googleResults = await hydrateAutocompleteSparse(
          acData,
          new Set(),
          Math.min(3, limit),
        );
        via = "autocomplete";
      }
    }

    // Provider down or too slow: reuse the last good answer for this query in
    // this service area (any centre) rather than showing the rider an error.
    let servedStale = false;
    if (googleResults.length === 0 && providerErrorStatus) {
      const { data: stale } = await supabase
        .from("location_search_cache")
        .select("results")
        .eq("service_area_id", serviceAreaId)
        .in("normalized_query", plan.textQueries.map(normaliseQuery))
        .order("last_used_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const staleRows = (stale?.results ?? []) as OnecabLocationResult[];
      if (staleRows.length > 0) {
        googleResults = staleRows.map((row) => ({
          ...row,
          distance_from_search_centre_metres: haversineMetres(
            searchLat,
            searchLng,
            row.latitude,
            row.longitude,
          ),
        }));
        servedStale = true;
        via = "cache_stale";
      }
    }

    console.log(JSON.stringify({
      fn: "search-onecab-locations",
      query_length: query.length,
      via,
      results: googleResults.length,
      provider_status: providerErrorStatus,
      provider_ms: Date.now() - startedAt,
    }));

    if (googleResults.length === 0 && providerErrorStatus && landmarks.length === 0) {
      return json({
        success: false,
        message: SEARCH_UNAVAILABLE,
        provider_status: providerErrorStatus,
      }, 502);
    }

    // ---- 4. Persist cache (best effort) — never cache an empty Google miss
    if (googleResults.length > 0 && !servedStale) {
      await supabase.from("location_search_cache").upsert({
        cache_key: cacheKey,
        service_area_id: serviceAreaId,
        normalized_query: normaliseQuery(query),
        language_code: language,
        centre_lat: searchLat,
        centre_lng: searchLng,
        radius_metres: radius,
        results: googleResults,
        hit_count: 0,
        last_used_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
      }, { onConflict: "cache_key" });
    }

    // Rank landmarks + Google together (same as cache path). Never prepend
    // landmarks then slice — that truncated Google to zero on short prefixes.
    return json({
      success: true,
      country_code: countryCode,
      service_area_id: serviceAreaId,
      results: rankLocationSearchResults([...landmarks, ...googleResults], query).slice(0, limit),
      source: servedStale ? "cache_stale" : googleResults.length > 0 ? "google_places" : "landmarks_only",
    });
  } catch (err) {
    console.error("[search-onecab-locations] error", err);
    return json({ success: false, error: (err as Error).message }, 500);
  }
});
