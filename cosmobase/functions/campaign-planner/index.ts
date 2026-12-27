// Supabase Edge Function: AI Campaign Planner
// POST /functions/v1/campaign-planner
// Body: { brief: string, contact_list_ids?: string[], wa_number_ids?: string[] }
// Returns: { campaign_id, plan, message_templates, estimated_audience }

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const MODELS_API_KEY = Deno.env.get("MODELS_API_KEY")!;
const MODELS_BASE_URL = Deno.env.get("MODELS_BASE_URL") ?? "https://models-six-beige.vercel.app/api/v1";
const MODELS_MODEL = "models/auto";

// ── Types ─────────────────────────────────────────────────────────────────────

interface CampaignPlan {
  campaign_name: string;
  objective: string;
  target_audience_description: string;
  key_messages: string[];
  tone: string;                    // professional | friendly | urgent | casual
  call_to_action: string;
  optimal_send_times: string[];    // e.g. ["Tuesday 10am", "Thursday 2pm"]
  recommended_frequency: string;   // e.g. "once" | "3x over 2 weeks"
  compliance_notes: string[];      // opt-out reminder, consent acknowledgement etc.
  estimated_duration_days: number;
  daily_send_target: number;
}

interface MessageTemplate {
  variant_id: string;
  label: string;                   // e.g. "Initial outreach v1"
  message_text: string;
  placeholders: string[];          // e.g. ["{{first_name}}", "{{product}}"]
  use_when: string;
}

interface PlannerResponse {
  campaign_id: string;
  name: string;
  plan: CampaignPlan;
  message_templates: MessageTemplate[];
  estimated_audience: number;
  estimated_duration_days: number;
  scheduled_start: string | null;
}

// ── LLM call ──────────────────────────────────────────────────────────────────

async function llmChat(
  messages: { role: string; content: string }[],
): Promise<string> {
  const res = await fetch(`${MODELS_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${MODELS_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODELS_MODEL,
      messages,
      temperature: 0.4,
      response_format: { type: "json_object" },
    }),
  });
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? "{}";
}

// ── AI Planner ────────────────────────────────────────────────────────────────

async function generateCampaignPlan(
  brief: string,
  audienceSize: number,
  listNames: string[],
): Promise<{ plan: CampaignPlan; templates: MessageTemplate[] }> {

  const systemPrompt = `You are an expert WhatsApp marketing campaign planner specialising in opt-in compliance.
Your job is to create a detailed, actionable campaign plan from a user's brief.

Rules you MUST follow:
1. All messaging must be to opted-in contacts only.
2. Every message must include a clear opt-out instruction (e.g. "Reply STOP to unsubscribe").
3. Do NOT suggest sending to people who haven't given explicit permission.
4. Respect WhatsApp platform send limits: max 250 messages/day per number (conservative), minimum 3s delay between sends.
5. Keep messages under 1000 characters.
6. No misleading claims, no urgency manipulation, no spam tactics.

Return a single valid JSON object with exactly this shape:
{
  "plan": {
    "campaign_name": string,
    "objective": string,
    "target_audience_description": string,
    "key_messages": string[],
    "tone": "professional" | "friendly" | "urgent" | "casual",
    "call_to_action": string,
    "optimal_send_times": string[],
    "recommended_frequency": string,
    "compliance_notes": string[],
    "estimated_duration_days": number,
    "daily_send_target": number
  },
  "message_templates": [
    {
      "variant_id": string,
      "label": string,
      "message_text": string,
      "placeholders": string[],
      "use_when": string
    }
  ]
}

Create 2-4 message variants (initial + follow-up if multi-touch).
Each message MUST end with: "Reply STOP to unsubscribe."
Use {{first_name}} placeholder where personalisation makes sense.
The daily_send_target must be ≤ 250 * number_of_available_numbers and ≤ total audience.`;

  const userMsg = `Campaign Brief: ${brief}

Audience: ${audienceSize} opted-in contacts across lists: ${listNames.join(", ") || "default list"}

Plan a complete WhatsApp outreach campaign that is effective, compliant, and respectful.`;

  const raw = await llmChat([
    { role: "system", content: systemPrompt },
    { role: "user", content: userMsg },
  ]);

  const parsed = JSON.parse(raw);
  return {
    plan: parsed.plan as CampaignPlan,
    templates: (parsed.message_templates ?? []) as MessageTemplate[],
  };
}

// ── Build message queue ────────────────────────────────────────────────────────

async function buildMessageQueue(
  campaignId: string,
  contactListIds: string[],
  waNumberIds: string[],
  templates: MessageTemplate[],
  scheduledStart: Date,
  plan: CampaignPlan,
  overrideDelayMs?: number,
): Promise<number> {
  if (!templates.length || !waNumberIds.length) return 0;

  // Fetch all opted-in contacts from target lists
  const { data: members } = await supabase
    .from("contact_list_members")
    .select("contact_id")
    .in("list_id", contactListIds);

  if (!members?.length) return 0;

  const contactIds = [...new Set(members.map((m) => m.contact_id))];

  const { data: contacts } = await supabase
    .from("contacts")
    .select("id, whatsapp_id, display_name, custom_data")
    .in("id", contactIds)
    .eq("opted_out", false);

  if (!contacts?.length) return 0;

  // Use the first (main) template for initial outreach
  const primaryTemplate = templates[0];
  const dailyLimit = plan.daily_send_target || 200;
  const delayMs = overrideDelayMs ??
    (plan.daily_send_target
      ? Math.max(3000, Math.floor((24 * 3600 * 1000) / dailyLimit))
      : 3000);

  // Spread contacts across available wa_numbers (round robin)
  const messages = contacts.map((contact, idx) => {
    const assignedNumber = waNumberIds[idx % waNumberIds.length];
    const firstName = (contact.display_name ?? "").split(" ")[0] || "there";

    // Personalise message
    const text = primaryTemplate.message_text
      .replace(/\{\{first_name\}\}/gi, firstName)
      .replace(/\{\{name\}\}/gi, contact.display_name ?? "")
      .replace(/\{\{whatsapp_id\}\}/gi, contact.whatsapp_id);

    // Stagger scheduled_at
    const staggerMs = idx * delayMs;
    const scheduled = new Date(scheduledStart.getTime() + staggerMs);

    return {
      campaign_id: campaignId,
      contact_id: contact.id,
      wa_number_id: assignedNumber,
      message_text: text,
      status: "queued",
      scheduled_at: scheduled.toISOString(),
    };
  });

  // Insert in batches of 500
  const BATCH = 500;
  let inserted = 0;
  for (let i = 0; i < messages.length; i += BATCH) {
    const { error } = await supabase
      .from("campaign_messages")
      .insert(messages.slice(i, i + BATCH));
    if (!error) inserted += Math.min(BATCH, messages.length - i);
  }

  return inserted;
}

// ── HTTP Handler ──────────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  // Auth check – only authenticated users can create campaigns
  const authHeader = req.headers.get("Authorization") ?? "";
  const { data: { user }, error: authError } = await supabase.auth.getUser(
    authHeader.replace("Bearer ", ""),
  );
  if (authError || !user) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401, headers: { "Content-Type": "application/json" },
    });
  }

  let body: {
    brief: string;
    contact_list_ids?: string[];
    prospect_list_ids?: string[];
    campaign_type?: "contact_list" | "prospecting" | "mixed";
    deduplicate_global?: boolean;
    wa_number_ids?: string[];
    scheduled_start?: string;
    timezone?: string;
    send_window_start?: string;
    send_window_end?: string;
    send_days?: string[];
    max_messages_per_day?: number;
    delay_between_messages_ms?: number;
  };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }

  if (!body.brief?.trim()) {
    return new Response(JSON.stringify({ error: "brief is required" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }

  try {
    // ── Fetch lists + numbers context ────────────────────────────────────────
    const listIds = body.contact_list_ids ?? [];
    const numberIds = body.wa_number_ids ?? [];

    // Get audience count
    let audienceSize = 0;
    let listNames: string[] = [];

    if (listIds.length) {
      const { data: lists } = await supabase
        .from("contact_lists")
        .select("id, name")
        .in("id", listIds);

      listNames = (lists ?? []).map((l) => l.name);

      const { count } = await supabase
        .from("contact_list_members")
        .select("contact_id", { count: "exact", head: true })
        .in("list_id", listIds);
      audienceSize = count ?? 0;
    } else {
      // Default: all opted-in contacts
      const { count } = await supabase
        .from("contacts")
        .select("*", { count: "exact", head: true })
        .eq("opted_out", false);
      audienceSize = count ?? 0;
    }

    // ── Generate AI plan ─────────────────────────────────────────────────────
    const { plan, templates } = await generateCampaignPlan(
      body.brief,
      audienceSize,
      listNames,
    );

    // ── Create campaign record ────────────────────────────────────────────────
    const scheduledStart = body.scheduled_start
      ? new Date(body.scheduled_start)
      : null;

    const { data: campaign, error: insertError } = await supabase
      .from("campaigns")
      .insert({
        name: plan.campaign_name,
        status: scheduledStart ? "scheduled" : "draft",
        ai_brief: body.brief,
        ai_plan: plan,
        message_templates: templates,
        contact_list_ids: listIds.length ? listIds : null,
        prospect_list_ids: (body.prospect_list_ids ?? []).length ? body.prospect_list_ids : null,
        campaign_type: body.campaign_type ?? "contact_list",
        deduplicate_global: body.deduplicate_global ?? true,
        estimated_audience: audienceSize,
        scheduled_start: scheduledStart?.toISOString() ?? null,
        scheduled_end: null,
        timezone: body.timezone ?? "UTC",
        send_window_start: body.send_window_start ?? "09:00",
        send_window_end: body.send_window_end ?? "20:00",
        send_days: body.send_days ?? ["Mon", "Tue", "Wed", "Thu", "Fri"],
        assigned_wa_number_ids: numberIds.length ? numberIds : null,
        max_messages_per_day: body.max_messages_per_day ?? plan.daily_send_target,
        delay_between_messages_ms: body.delay_between_messages_ms ?? 3000,
        total_recipients: audienceSize,
      })
      .select()
      .single();

    if (insertError || !campaign) {
      throw new Error(insertError?.message ?? "Failed to create campaign");
    }

    // ── Log AI planning ───────────────────────────────────────────────────────
    await supabase.from("campaign_logs").insert({
      campaign_id: campaign.id,
      level: "info",
      message: "AI campaign plan generated",
      meta: { templates_count: templates.length, audience_size: audienceSize },
    });

    // ── Build message queue if scheduled ─────────────────────────────────────
    let queuedCount = 0;
    if (scheduledStart && listIds.length && numberIds.length) {
      queuedCount = await buildMessageQueue(
        campaign.id,
        listIds,
        numberIds,
        templates,
        scheduledStart,
        plan,
        body.delay_between_messages_ms,
      );

      // Update total_recipients to actual queued
      await supabase
        .from("campaigns")
        .update({ total_recipients: queuedCount })
        .eq("id", campaign.id);

      await supabase.from("campaign_logs").insert({
        campaign_id: campaign.id,
        level: "info",
        message: `Message queue built: ${queuedCount} messages queued`,
        meta: { queued: queuedCount },
      });
    }

    const response: PlannerResponse = {
      campaign_id: campaign.id,
      name: campaign.name,
      plan,
      message_templates: templates,
      estimated_audience: audienceSize,
      estimated_duration_days: plan.estimated_duration_days,
      scheduled_start: scheduledStart?.toISOString() ?? null,
    };

    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("Campaign planner error:", err);
    return new Response(
      JSON.stringify({ error: "Internal error", detail: String(err) }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
});
