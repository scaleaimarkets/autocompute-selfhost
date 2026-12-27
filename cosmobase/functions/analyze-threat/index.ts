
import { serve } from 'https://deno.land/std@0.177.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// CORS headers for browser security
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

serve(async (req) => {
  // This is needed if you're planning to invoke your function from a browser.
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    // Create a Supabase client with the Auth context of the user that called the function.
    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      { global: { headers: { Authorization: req.headers.get('Authorization')! } } }
    )

    // Get the user from the auth context.
    const { data: { user } } = await supabaseClient.auth.getUser();
    if (!user) {
        return new Response(JSON.stringify({ error: 'User not authenticated' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    const { property } = await req.json();

    // --- Threat Analysis Simulation ---
    // In a real-world scenario, this is where you would call the DeepSeek API or another analysis engine.
    const threats = ['SQL Injection Vulnerability', 'Cross-Site Scripting (XSS)', 'Outdated Server Software', 'Insecure API Endpoint'];
    const riskLevels = ['high', 'medium', 'low'] as const;
    let analysisResult = 'Scan complete. No threats found.';
    let threatFound = false;
    let riskLevel: 'high' | 'medium' | 'low' = 'low';
    let alertCreated = false;

    // Simulate finding a threat ~30% of the time.
    if (Math.random() < 0.3) {
      threatFound = true;
      const randomThreat = threats[Math.floor(Math.random() * threats.length)];
      riskLevel = riskLevels[Math.floor(Math.random() * riskLevels.length)];
      analysisResult = `Threat Found: ${randomThreat} on property ${property.name}.`;

      // If a threat is found, create a security alert.
      const { error: insertError } = await supabaseClient.from('security_alerts').insert({
        risk_level: riskLevel,
        description: `[${property.type}] ${randomThreat} detected on ${property.name}`,
        resolved: false,
      });

      if (insertError) {
        console.error('Error inserting security alert:', insertError);
      } else {
        alertCreated = true;
      }
    }
    // --- End Simulation ---

    return new Response(JSON.stringify({ analysis: analysisResult, threatFound, riskLevel, alertCreated }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 200,
    });

  } catch (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 400,
    });
  }
});
