/**
 * Observability-only — preauth Edge timing attaches on every response path.
 */
import { createPreauthEdgeTiming } from "../../functions/_shared/preauthEdgeTimingSSOT.ts";

Deno.test("preauthEdgeTiming flat fields include edge_total and revolut split", async () => {
  const t = createPreauthEdgeTiming(1_000);
  t.markAuthStart();
  await new Promise((r) => setTimeout(r, 5));
  t.markAuthEnd();
  t.markDbLookupStart();
  t.markDbLookupEnd();
  t.markValidationStart();
  t.markValidationEnd();
  t.markRevolutRequestStart();
  await new Promise((r) => setTimeout(r, 5));
  t.markRevolutRequestEnd();
  t.markRevolutResponseStart();
  await new Promise((r) => setTimeout(r, 5));
  t.markRevolutResponseEnd();
  t.markPersistStart();
  t.markPersistEnd();
  const body = t.attachToBody({ success: true, status: "payment_processing" });
  if (typeof body.edge_total_ms !== "number" || body.edge_total_ms < 10) {
    throw new Error(`edge_total_ms missing/low: ${body.edge_total_ms}`);
  }
  if (body.edge_preauth_server_ms !== body.edge_total_ms) {
    throw new Error("edge_preauth_server_ms alias mismatch");
  }
  if (typeof body.edge_revolut_request_ms !== "number") {
    throw new Error("edge_revolut_request_ms missing");
  }
  if (typeof body.edge_revolut_response_ms !== "number") {
    throw new Error("edge_revolut_response_ms missing");
  }
  if (typeof body.edge_accounted_wall_ms !== "number") {
    throw new Error("edge_accounted_wall_ms missing");
  }
  if (typeof body.edge_unaccounted_ms !== "number") {
    throw new Error("edge_unaccounted_ms missing");
  }
  if (!body.booking_milestones || typeof body.booking_milestones.hold_duration_ms !== "number") {
    throw new Error("booking_milestones.hold_duration_ms missing on processing path");
  }
});

Deno.test("preauthEdgeTiming attachToBody stamps book_correlation_id from client_action_id", () => {
  const t = createPreauthEdgeTiming(1_000);
  t.markAuthStart();
  t.markAuthEnd();
  const body = t.attachToBody({
    success: true,
    client_action_id: "cai-corr-1",
  }) as Record<string, unknown>;
  if (body.book_correlation_id !== "cai-corr-1") {
    throw new Error(`book_correlation_id missing: ${String(body.book_correlation_id)}`);
  }
  if (body.client_action_id !== "cai-corr-1") {
    throw new Error("client_action_id must remain the shared correlation id");
  }
});
