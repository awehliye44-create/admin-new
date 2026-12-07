import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { z } from 'npm:zod@3';
import { canAccessCorporateInvoice } from './access.ts';

const requestSchema = z.object({ trip_id: z.string().uuid() }).strict();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
});

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  try {
    const url = Deno.env.get('SUPABASE_URL');
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !anonKey || !serviceKey) return json({ error: 'Invoice service unavailable' }, 503);
    const authorization = req.headers.get('Authorization');
    if (!authorization?.startsWith('Bearer ')) return json({ error: 'Unauthorized' }, 401);
    const client = createClient(url, anonKey, { global: { headers: { Authorization: authorization } } });
    const { data: auth, error: authError } = await client.auth.getClaims(authorization.slice(7));
    if (authError || !auth?.claims?.sub) return json({ error: 'Unauthorized' }, 401);
    const parsed = requestSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return json({ error: 'A valid trip ID is required' }, 400);
    const { data: trip, error: tripError } = await client.from('trips')
      .select('id, corporate_account_id').eq('id', parsed.data.trip_id).maybeSingle();
    if (tripError || !trip?.corporate_account_id) return json({ error: 'Invoice not found' }, 404);
    const { data: access, error: accessError } = await client.rpc('has_corporate_access', {
      p_user_id: auth.claims.sub, p_corporate_account_id: trip.corporate_account_id,
    });
    if (accessError || !canAccessCorporateInvoice(trip, access === true)) return json({ error: 'Forbidden' }, 403);

    // Delegate numbering, payment eligibility, templates, branding and PDF generation
    // to the existing admin service. This endpoint never implements a second renderer.
    const response = await fetch(`${url}/functions/v1/trip-invoice-process`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trip_id: trip.id, action: 'download' }),
    });
    const result = await response.json();
    if (!response.ok || result.success !== true) {
      return json({ error: result.error || 'This trip invoice is not available yet' }, response.ok ? 400 : response.status);
    }
    const pdfUrl = result.pdf_url ?? result.pdfUrl;
    if (typeof pdfUrl !== 'string' || !pdfUrl.startsWith('https://')) return json({ error: 'Invoice PDF unavailable' }, 502);
    return json({ success: true, pdf_url: pdfUrl, invoice_no: result.invoice_no ?? result.invoiceNo ?? null });
  } catch {
    return json({ error: 'Could not load the invoice. Please try again.' }, 500);
  }
});