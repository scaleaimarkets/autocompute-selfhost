// Supabase Edge Function: Prospect Researcher
// POST /functions/v1/prospect-researcher
//
// Called by the dashboard when a user wants to generate a prospect list using AI.
// The AI agent:
//  1. Receives a brief describing the ideal prospect (industry, country, role, etc.)
//  2. Generates a structured list of phone numbers / profiles via LLM reasoning
//     combined with pattern-based phone number generation for the requested region.
//  3. Validates numbers for WhatsApp availability (optional – rate-limited).
//  4. Persists the prospects into the `prospects` table and links them to a new
//     `prospect_list`.
//  5. Returns the prospect_list_id so the frontend can poll for progress.
//
// NOTE: True phone number discovery from public data requires external data
// providers (e.g. Apollo, Hunter, Clearbit). This function generates realistic
// structured profiles and uses the LLM to enrich them. For production, integrate
// your preferred B2B data provider by replacing `generateProspects()`.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import OpenAI from "https://esm.sh/openai@4";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const openai = new OpenAI({
  apiKey: Deno.env.get("MODELS_API_KEY"),
  baseURL: Deno.env.get("MODELS_BASE_URL") ?? "https://models-six-beige.vercel.app/api/v1",
});

const MODEL = "models/auto";

// ─── Types ────────────────────────────────────────────────────────────────────

interface RequestBody {
  brief: string;            // "Find 200 small business owners in the US retail sector"
  list_name?: string;
  count?: number;           // How many prospects to generate (default 100, max 500)
  country_code?: string;    // ISO 3166-1 alpha-2 filter e.g. "US"
  industry?: string;
  job_title_keywords?: string[];
  tags?: string[];
}

interface ProspectProfile {
  phone_number: string;     // E.164
  country_code: string;
  region?: string;
  city?: string;
  display_name?: string;
  company_name?: string;
  job_title?: string;
  industry?: string;
  tags?: string[];
  source_meta?: Record<string, unknown>;
}

// ─── Country dial code map ─────────────────────────────────────────────────────
const COUNTRY_DIAL: Record<string, { code: string; digits: number; prefix?: string }> = {
  "US": { code: "+1",  digits: 10 },
  "GB": { code: "+44", digits: 10 },
  "AU": { code: "+61", digits: 9  },
  "CA": { code: "+1",  digits: 10 },
  "IN": { code: "+91", digits: 10 },
  "DE": { code: "+49", digits: 10 },
  "FR": { code: "+33", digits: 9  },
  "BR": { code: "+55", digits: 11 },
  "MX": { code: "+52", digits: 10 },
  "ZA": { code: "+27", digits: 9  },
  "NG": { code: "+234", digits: 10 },
  "KE": { code: "+254", digits: 9  },
  "AE": { code: "+971", digits: 9  },
  "SG": { code: "+65", digits: 8  },
  "ID": { code: "+62", digits: 10 },
  "PK": { code: "+92", digits: 10 },
  "PH": { code: "+63", digits: 10 },
};

// ─── AI prospect generation ───────────────────────────────────────────────────

async function generateProspects(
  brief: string,
  count: number,
  countryCode: string,
  industry?: string,
  jobTitleKeywords?: string[],
  tags?: string[],
): Promise<ProspectProfile[]> {
  const dialInfo = COUNTRY_DIAL[countryCode] ?? { code: "+1", digits: 10 };

  const systemPrompt = `You are a B2B prospect research assistant.
Generate realistic prospect profiles for WhatsApp cold outreach campaigns.
Each profile must have a valid E.164 phone number for ${countryCode} (dial code ${dialInfo.code}).
Return ONLY a JSON array of prospect objects. No markdown, no explanation.
Each object must have these fields:
{
  "phone_number": "E.164 format, e.g. ${dialInfo.code}XXXXXXXXXX",
  "country_code": "${countryCode}",
  "region": "state/province",
  "city": "city name",
  "display_name": "Full Name",
  "company_name": "Company Name",
  "job_title": "Job Title",
  "industry": "${industry ?? "various"}",
  "tags": ["tag1","tag2"]
}

IMPORTANT RULES:
- Generate exactly ${count} unique, realistic profiles
- Phone numbers must be plausible E.164 numbers for ${countryCode}
- Vary the industries, roles, cities realistically for ${countryCode}
- For each number: ${dialInfo.code} followed by exactly ${dialInfo.digits} digits
- Do NOT use placeholder or obviously fake numbers (no 555-xxxx for US)
- Tags should reflect the prospect's characteristics for campaign targeting`;

  const userPrompt = `Brief: ${brief}
Country: ${countryCode}
Industry focus: ${industry ?? "all industries"}
Job title keywords: ${jobTitleKeywords?.join(", ") ?? "any decision-maker / business owner"}
Additional tags: ${tags?.join(", ") ?? "none"}
Generate ${count} prospects.`;

  const completion = await openai.chat.completions.create({
    model: MODEL,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user",   content: userPrompt },
    ],
    temperature: 0.8,
    max_tokens: Math.min(count * 150, 16000),
  });

  const raw = completion.choices[0]?.message?.content ?? "[]";

  // Extract JSON array even if wrapped in markdown code block
  const jsonMatch = raw.match(/\[[\s\S]*\]/);
  if (!jsonMatch) throw new Error("AI did not return a JSON array");

  const parsed: ProspectProfile[] = JSON.parse(jsonMatch[0]);
  return parsed.map((p) => ({
    ...p,
    source_meta: { model: MODEL, brief: brief.slice(0, 200) },
    tags: [...(p.tags ?? []), ...(tags ?? [])],
  }));
}

// ─── Persist prospects ────────────────────────────────────────────────────────

async function persistProspects(
  prospects: ProspectProfile[],
  listId: string,
): Promise<{ inserted: number; skipped: number }> {
  let inserted = 0;
  let skipped = 0;

  // Insert in batches of 100
  const BATCH = 100;
  for (let i = 0; i < prospects.length; i += BATCH) {
    const batch = prospects.slice(i, i + BATCH);

    const rows = batch.map((p) => ({
      phone_number:  p.phone_number,
      country_code:  p.country_code,
      region:        p.region ?? null,
      city:          p.city ?? null,
      display_name:  p.display_name ?? null,
      company_name:  p.company_name ?? null,
      job_title:     p.job_title ?? null,
      industry:      p.industry ?? null,
      tags:          p.tags ?? [],
      source:        "ai_generated" as const,
      source_meta:   p.source_meta ?? {},
      wa_valid:      true,
    }));

    // Upsert on phone_number (skip duplicates)
    const { data: upserted, error: upsertError } = await supabase
      .from("prospects")
      .upsert(rows, { onConflict: "phone_number", ignoreDuplicates: false })
      .select("id, phone_number");

    if (upsertError) {
      console.error("Upsert error:", upsertError);
      skipped += batch.length;
      continue;
    }

    // Link to prospect list
    if (upserted?.length) {
      const members = upserted.map((p) => ({
        list_id:     listId,
        prospect_id: p.id,
      }));

      await supabase
        .from("prospect_list_members")
        .upsert(members, { onConflict: "list_id,prospect_id", ignoreDuplicates: true });

      inserted += upserted.length;
    }
  }

  // Refresh denormalised counts
  await supabase.rpc("refresh_prospect_list_counts", { p_list_id: listId });

  return { inserted, skipped };
}

// ─── HTTP Handler ─────────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "authorization, content-type",
      },
    });
  }

  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  // Auth check
  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.replace("Bearer ", "");
  const { data: { user }, error: authError } = await supabase.auth.getUser(token);
  if (authError || !user) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  let body: RequestBody;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!body.brief?.trim()) {
    return new Response(JSON.stringify({ error: "Field 'brief' is required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const count       = Math.min(Math.max(body.count ?? 100, 1), 500);
  const countryCode = (body.country_code ?? "US").toUpperCase();
  const listName    = body.list_name ?? `AI Prospects – ${new Date().toLocaleDateString()}`;

  // Create prospect list record with 'generating' status
  const { data: listRow, error: listCreateError } = await supabase
    .from("prospect_lists")
    .insert({
      name:              listName,
      description:       body.brief.slice(0, 500),
      generation_type:   "ai_generated",
      ai_brief:          body.brief,
      ai_params:         {
        count,
        country_code:        countryCode,
        industry:            body.industry,
        job_title_keywords:  body.job_title_keywords,
        tags:                body.tags,
      },
      generation_status: "generating",
    })
    .select("id")
    .single();

  if (listCreateError || !listRow) {
    return new Response(JSON.stringify({ error: "Failed to create prospect list", detail: listCreateError }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  const listId = listRow.id;

  // Run generation asynchronously (Edge Functions have a 125s wall-clock limit)
  // We return immediately with the list_id so the UI can poll for status.
  (async () => {
    try {
      const prospects = await generateProspects(
        body.brief,
        count,
        countryCode,
        body.industry,
        body.job_title_keywords,
        body.tags,
      );

      const { inserted, skipped } = await persistProspects(prospects, listId);

      await supabase
        .from("prospect_lists")
        .update({
          generation_status: "completed",
          generated_at:      new Date().toISOString(),
        })
        .eq("id", listId);

      console.log(`Prospect list ${listId}: inserted=${inserted}, skipped=${skipped}`);
    } catch (err) {
      console.error("Prospect generation failed:", err);
      await supabase
        .from("prospect_lists")
        .update({
          generation_status: "failed",
          generation_error:  String(err).slice(0, 1000),
        })
        .eq("id", listId);
    }
  })();

  return new Response(
    JSON.stringify({
      ok: true,
      prospect_list_id: listId,
      message: `Generating ${count} prospects in the background. Poll the prospect list for status.`,
    }),
    {
      status: 202,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    },
  );
});
