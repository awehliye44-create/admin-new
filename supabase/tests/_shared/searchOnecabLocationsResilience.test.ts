/**
 * Behaviour: address suggestions survive a slow, empty or failing provider.
 * Run: deno test --no-lock --allow-all supabase/tests/_shared/searchOnecabLocationsResilience.test.ts
 */
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  planProviderLookups,
} from "../../functions/search-onecab-locations/lib/onecabLocationSearchSSOT.ts";

const SA = "cb58f1bd-8b6f-45b9-ad31-b3140309892c";
type Mode = "ok" | "empty" | "timeout" | "http500";
const state = {
  text: "empty" as Mode,
  autocomplete: "ok" as Mode,
  details: "ok" as Mode,
  stale: [] as unknown[],
  calls: [] as string[],
  cacheWrites: 0,
};

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function provider(mode: Mode, ok: unknown): Promise<Response> {
  if (mode === "timeout") {
    await new Promise((r) => setTimeout(r, 5));
    throw new DOMException("Signal timed out.", "TimeoutError");
  }
  if (mode === "http500") return reply({ error: "boom" }, 500);
  return reply(mode === "empty" ? {} : ok);
}

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (url.includes("/auth/v1/user")) return reply({ id: "u1", aud: "authenticated", role: "authenticated" });
  if (url.includes("/rest/v1/location_search_rollout")) {
    return reply([{ global_enabled: true, google_places_enabled: true, enabled_service_area_ids: [], min_query_length: 2, max_results: 8 }]);
  }
  if (url.includes("/rest/v1/service_areas")) {
    return reply([{ id: SA, region_id: null, name: "Milton Keynes", country: "GB", center_lat: 52.04, center_lng: -0.76, geo_boundary: null }]);
  }
  if (url.includes("/rest/v1/onecab_location_landmarks")) return reply([]);
  if (url.includes("/rest/v1/location_search_cache")) {
    if (method !== "GET") { state.cacheWrites++; return new Response(null, { status: 201 }); }
    return reply(url.includes("normalized_query=in.") ? state.stale : []);
  }
  if (url.includes("places:searchText")) {
    const q = JSON.parse(String(init?.body)).textQuery;
    state.calls.push(`text:${q}`);
    return provider(state.text, { places: [{ id: "p-text", displayName: { text: "MK13 7NS" }, formattedAddress: "Milton Keynes MK13 7NS", location: { latitude: 52.05, longitude: -0.79 } }] });
  }
  if (url.includes("places:autocomplete")) {
    state.calls.push("autocomplete");
    return provider(state.autocomplete, { suggestions: [{ placePrediction: { placeId: "p-ac", structuredFormat: { mainText: { text: "MK13 7NS" }, secondaryText: { text: "Milton Keynes" } } } }] });
  }
  if (url.includes("places.googleapis.com/v1/places/")) {
    state.calls.push("details");
    return provider(state.details, { id: "p-ac", displayName: { text: "MK13 7NS" }, formattedAddress: "Milton Keynes MK13 7NS", location: { latitude: 52.05, longitude: -0.79 } });
  }
  throw new Error(`unexpected fetch ${url}`);
}) as typeof fetch;

Deno.env.set("SUPABASE_URL", "http://stub.local");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "stub");
Deno.env.set("GOOGLE_API_KEY", "stub");
let handler: (req: Request) => Promise<Response> = () => Promise.reject(new Error("no handler"));
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => { handler = h; return {}; };
await import("../../functions/search-onecab-locations/index.ts");

async function search(query: string, setup: Partial<typeof state> = {}) {
  Object.assign(state, { text: "empty", autocomplete: "ok", details: "ok", stale: [], calls: [], cacheWrites: 0 }, setup);
  const res = await handler(new Request("http://stub.local/search-onecab-locations", {
    method: "POST",
    headers: { Authorization: "Bearer user-token", "Content-Type": "application/json" },
    body: JSON.stringify({ action: "search", query, service_area_id: SA, user_latitude: 52.01, user_longitude: -0.74 }),
  }));
  return { status: res.status, body: await res.json() };
}

const opts = { sanitizeOps: false, sanitizeResources: false };

Deno.test("compact postcode is also searched spaced; partial codes and words are not", () => {
  assertEquals(planProviderLookups("mk137ns"), { textQueries: ["mk137ns", "mk13 7ns"], autocompleteInParallel: true });
  assertEquals(planProviderLookups("mk137"), { textQueries: ["mk137"], autocompleteInParallel: true });
  assertEquals(planProviderLookups("tesco"), { textQueries: ["tesco"], autocompleteInParallel: false });
});

Deno.test("mk137ns: Text Search finds nothing, Autocomplete (started alongside) supplies the suggestion", opts, async () => {
  const { status, body } = await search("mk137ns");
  assertEquals(status, 200);
  assertEquals(body.results.length, 1);
  assertEquals(body.results[0].provider_place_id, "p-ac");
  assertEquals(state.calls.slice(0, 3), ["autocomplete", "text:mk137ns", "text:mk13 7ns"]);
});

Deno.test("plain place name: Autocomplete is not called when Text Search answers", opts, async () => {
  const { status, body } = await search("tesco", { text: "ok" });
  assertEquals(status, 200);
  assertEquals(body.results[0].provider_place_id, "p-text");
  assertEquals(state.calls, ["text:tesco"]);
});

Deno.test("provider timeouts are a 502 'unavailable', never a crashed 500", opts, async () => {
  const { status, body } = await search("mk137ns", { text: "timeout", autocomplete: "timeout" });
  assertEquals(status, 502);
  assertEquals(body.success, false);
  assertEquals(body.provider_status, 504);
});

Deno.test("Place Details timing out does not crash the search", opts, async () => {
  const { status } = await search("mk137ns", { details: "timeout" });
  assertEquals(status, 502);
});

Deno.test("provider failure falls back to the last good answer and does not re-cache it", opts, async () => {
  const stale = [{ results: [{ id: "old", source: "GOOGLE_PLACES", provider_place_id: "old", display_name: "MK13 7NS", short_name: "MK13 7NS", address_text: "Milton Keynes MK13 7NS", latitude: 52.05, longitude: -0.79, category: "postal_code", country_code: "GB", region_id: null, service_area_id: SA, inside_service_area: true, distance_from_search_centre_metres: 1, is_verified_local_landmark: false }] }];
  const { status, body } = await search("mk137ns", { text: "http500", autocomplete: "timeout", stale });
  assertEquals(status, 200);
  assertEquals(body.source, "cache_stale");
  assertEquals(body.results[0].id, "old");
  assert(body.results[0].distance_from_search_centre_metres > 1000);
  assertEquals(state.cacheWrites, 0);
});
