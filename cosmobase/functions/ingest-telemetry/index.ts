import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-hs-api-key',
};

const toHex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

const hashKey = async (value: string) => {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return toHex(digest);
};

const getApiKey = (req: Request) => {
  const headerKey = req.headers.get('x-hs-api-key');
  if (headerKey) return headerKey;
  const auth = req.headers.get('authorization');
  if (auth?.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7);
  }
  return null;
};

const severityScore = (severity: string) => {
  switch (severity.toLowerCase()) {
    case 'critical':
      return 90;
    case 'high':
      return 75;
    case 'medium':
      return 50;
    case 'low':
      return 25;
    default:
      return 10;
  }
};

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    const apiKey = getApiKey(req);
    if (!apiKey) {
      return new Response(JSON.stringify({ error: 'Missing API key' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const keyHash = await hashKey(apiKey);
    const { data: keyRows, error: keyError } = await supabaseAdmin
      .from('api_keys')
      .select('id, user_id')
      .eq('key_hash', keyHash)
      .limit(1);

    if (keyError || !keyRows || keyRows.length === 0) {
      return new Response(JSON.stringify({ error: 'Invalid API key' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { user_id } = keyRows[0];
    const payload = await req.json();

    const source = payload.source || 'telemetry';
    const eventType = payload.event_type || 'event';
    const severity = payload.severity || 'low';
    const summary = payload.summary || null;
    const propertyId = payload.property_id || null;
    const propertyName = payload.property_name || null;

    let resolvedPropertyId = propertyId;
    if (!resolvedPropertyId && propertyName) {
      const { data: properties } = await supabaseAdmin
        .from('properties')
        .select('id')
        .eq('user_id', user_id)
        .eq('name', propertyName)
        .limit(1);
      resolvedPropertyId = properties?.[0]?.id ?? null;
    }

    const score = severityScore(severity);

    const { error: insertError } = await supabaseAdmin.from('telemetry_events').insert({
      user_id,
      property_id: resolvedPropertyId,
      source,
      event_type: eventType,
      severity,
      summary,
      score,
      raw: payload,
    });

    if (insertError) {
      return new Response(JSON.stringify({ error: insertError.message }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    await supabaseAdmin
      .from('api_keys')
      .update({ last_used_at: new Date().toISOString() })
      .eq('key_hash', keyHash);

    return new Response(JSON.stringify({ status: 'ok' }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
