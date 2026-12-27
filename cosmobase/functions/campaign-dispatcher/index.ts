// Supabase Edge Function: Campaign Dispatcher (v2)
// Handles opted-in contact campaigns AND cold outreach prospecting campaigns.
// POST /functions/v1/campaign-dispatcher
//
// Key features:
//  1. Multi-WA-number load balancing with capacity tracking
//  2. Daily + hourly throttle enforcement per WA number
//  3. Global deduplication via outreach_log
//  4. Auto-builds prospect message queues on first run
//  5. Autonomous lifecycle: activates scheduled campaigns, completes finished ones

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const WHATSAPP_API_VERSION = Deno.env.get("WHATSAPP_API_VERSION") ?? "v19.0";
const MAX_PER_RUN = 50;

interface QueuedMessage {
  id: string;
  campaign_id: string;
  contact_id: string | null;
  prospect_id: string | null;
  wa_number_id: string;
  message_text: string;
  scheduled_at: string;
  recipient_phone: string | null;
  contacts: { whatsapp_id: string } | null;
  wa_numbers: {
    phone_number_id: string;
    access_token: string;
    hourly_limit: number;
    daily_limit: number;
  };
  campaigns: {
    id: string;
    status: string;
    send_window_start: string;
    send_window_end: string;
    send_days: string[];
    timezone: string;
    delay_between_messages_ms: number;
    deduplicate_global: boolean;
    campaign_type: string;
  };
}

interface WaNumberCapacity {
  id: string;
  phone_number_id: string;
  access_token: string;
  hourly_limit: number;
  daily_limit: number;
  hourly_sent: number;
  daily_sent: number;
  available_hourly: number;
  available_daily: number;
}

async function sendWhatsApp(
  phoneNumberId: string,
  accessToken: string,
  toPhone: string,
  messageText: string,
): Promise<{ success: boolean; wa_message_id?: string; error?: string }> {
  try {
    const url = `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${phoneNumberId}/messages`;
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: toPhone,
        type: "text",
        text: { body: messageText, preview_url: false },
      }),
    });
    const data = await res.json();
    if (data.messages?.[0]?.id) return { success: true, wa_message_id: data.messages[0].id };
    return { success: false, error: data.error?.message ?? JSON.stringify(data) };
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

async function loadWaNumberCapacities(
  waNumberIds: string[],
): Promise<Map<string, WaNumberCapacity>> {
  const map = new Map<string, WaNumberCapacity>();
  if (!waNumberIds.length) return map;

  const { data: numbers } = await supabase
    .from("wa_numbers")
    .select("id, phone_number_id, access_token, hourly_limit, daily_limit")
    .in("id", waNumberIds)
    .eq("active", true);

  if (!numbers?.length) return map;

  const windowHour = new Date(); windowHour.setMinutes(0, 0, 0);
  const { data: hourly } = await supabase
    .from("throttle_counters")
    .select("wa_number_id, messages_sent")
    .in("wa_number_id", waNumberIds)
    .eq("window_hour", windowHour.toISOString());

  const { data: daily } = await supabase
    .from("wa_number_daily_stats")
    .select("wa_number_id, messages_sent")
    .in("wa_number_id", waNumberIds)
    .eq("stat_date", new Date().toISOString().slice(0, 10));

  const hourlyMap: Record<string, number> = {};
  const dailyMap: Record<string, number>  = {};
  for (const h of hourly ?? []) hourlyMap[h.wa_number_id] = h.messages_sent;
  for (const d of daily  ?? []) dailyMap[d.wa_number_id]  = d.messages_sent;

  for (const num of numbers) {
    const hs = hourlyMap[num.id] ?? 0;
    const ds = dailyMap[num.id]  ?? 0;
    map.set(num.id, {
      id: num.id,
      phone_number_id: num.phone_number_id,
      access_token: num.access_token,
      hourly_limit: num.hourly_limit,
      daily_limit:  num.daily_limit,
      hourly_sent:  hs,
      daily_sent:   ds,
      available_hourly: Math.max(0, num.hourly_limit - hs),
      available_daily:  Math.max(0, num.daily_limit  - ds),
    });
  }
  return map;
}

async function incrementThrottleCounter(waNumberId: string): Promise<void> {
  const windowHour = new Date(); windowHour.setMinutes(0, 0, 0);
  await supabase.rpc("increment_throttle_counter", {
    p_wa_number_id: waNumberId,
    p_window_hour: windowHour.toISOString(),
  }).catch(() => {});
}

async function incrementDailyStat(waNumberId: string): Promise<void> {
  await supabase.rpc("increment_wa_daily_stat", {
    p_wa_number_id: waNumberId,
    p_field: "messages_sent",
  }).catch(() => {});
}

function isWithinSendWindow(start: string, end: string, days: string[], tz: string): boolean {
  try {
    const tzDate = new Date(new Date().toLocaleString("en-US", { timeZone: tz }));
    const dayNames = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
    if (!days.includes(dayNames[tzDate.getDay()])) return false;
    const [sh, sm] = start.split(":").map(Number);
    const [eh, em] = end.split(":").map(Number);
    const cur = tzDate.getHours() * 60 + tzDate.getMinutes();
    return cur >= sh * 60 + sm && cur < eh * 60 + em;
  } catch { return true; }
}

async function wasAlreadyContacted(phone: string, campaignId: string): Promise<boolean> {
  const { count } = await supabase
    .from("outreach_log")
    .select("*", { count: "exact", head: true })
    .eq("phone_number", phone)
    .neq("campaign_id", campaignId);
  return (count ?? 0) > 0;
}

async function buildProspectQueue(campaign: {
  id: string;
  prospect_list_ids: string[] | null;
  assigned_wa_number_ids: string[] | null;
  message_templates: Array<{ message_text: string }> | null;
  scheduled_start: string | null;
  delay_between_messages_ms: number;
  deduplicate_global: boolean;
  max_messages_per_day: number;
}): Promise<number> {
  if (!campaign.prospect_list_ids?.length) return 0;
  if (!campaign.assigned_wa_number_ids?.length) return 0;
  if (!campaign.message_templates?.length) return 0;

  const { count: existingCount } = await supabase
    .from("campaign_messages")
    .select("*", { count: "exact", head: true })
    .eq("campaign_id", campaign.id);
  if ((existingCount ?? 0) > 0) return 0;

  const { data: members } = await supabase
    .from("prospect_list_members")
    .select("prospects(id, phone_number, opted_out, wa_valid)")
    .in("list_id", campaign.prospect_list_ids);

  if (!members?.length) return 0;

  type ProspectRow = { id: string; phone_number: string; opted_out: boolean; wa_valid: boolean };
  const prospects = (members as Array<{ prospects: ProspectRow | null }>)
    .map((m) => m.prospects)
    .filter((p): p is ProspectRow => p !== null && !p.opted_out && p.wa_valid);

  const waNumberIds = campaign.assigned_wa_number_ids;
  const templates   = campaign.message_templates;
  const startAt     = campaign.scheduled_start ? new Date(campaign.scheduled_start) : new Date();
  const delayMs     = campaign.delay_between_messages_ms ?? 3000;

  const messages: Array<Record<string, unknown>> = [];
  let timeOffset = 0;
  let waIdx      = 0;

  for (const prospect of prospects) {
    if (campaign.deduplicate_global) {
      const already = await wasAlreadyContacted(prospect.phone_number, campaign.id);
      if (already) continue;
    }

    const waNumberId = waNumberIds[waIdx % waNumberIds.length];
    waIdx++;
    const template   = templates[Math.floor(Math.random() * templates.length)];

    messages.push({
      campaign_id:     campaign.id,
      prospect_id:     prospect.id,
      contact_id:      null,
      wa_number_id:    waNumberId,
      message_text:    template.message_text,
      recipient_phone: prospect.phone_number,
      scheduled_at:    new Date(startAt.getTime() + timeOffset).toISOString(),
      status:          "queued",
    });
    timeOffset += delayMs;
  }

  const BATCH = 200;
  for (let i = 0; i < messages.length; i += BATCH) {
    await supabase.from("campaign_messages").insert(messages.slice(i, i + BATCH));
  }

  await supabase
    .from("campaigns")
    .update({ total_recipients: messages.length })
    .eq("id", campaign.id);

  return messages.length;
}

async function autoCompleteCampaigns(): Promise<void> {
  const { data: running } = await supabase.from("campaigns").select("id").eq("status", "running");
  if (!running?.length) return;
  for (const c of running) {
    const { count } = await supabase
      .from("campaign_messages")
      .select("*", { count: "exact", head: true })
      .eq("campaign_id", c.id)
      .in("status", ["queued", "sending"]);
    if ((count ?? 0) === 0) {
      await supabase.from("campaigns").update({ status: "completed" }).eq("id", c.id);
      await supabase.from("campaign_logs").insert({
        campaign_id: c.id,
        level: "info",
        message: "Campaign completed – all messages dispatched",
      });
    }
  }
}

async function dispatchMessages(): Promise<{
  processed: number; sent: number; failed: number; throttled: number; deduped: number;
}> {
  const now   = new Date().toISOString();
  const stats = { processed: 0, sent: 0, failed: 0, throttled: 0, deduped: 0 };

  await supabase
    .from("campaigns")
    .update({ status: "running" })
    .eq("status", "scheduled")
    .lte("scheduled_start", now);

  const { data: runningCampaigns } = await supabase
    .from("campaigns")
    .select("id, prospect_list_ids, assigned_wa_number_ids, message_templates, scheduled_start, delay_between_messages_ms, deduplicate_global, max_messages_per_day")
    .eq("status", "running");

  for (const campaign of runningCampaigns ?? []) {
    const hasProspects = Array.isArray((campaign as { prospect_list_ids?: string[] }).prospect_list_ids) &&
      ((campaign as { prospect_list_ids: string[] }).prospect_list_ids).length > 0;
    if (hasProspects) await buildProspectQueue(campaign as Parameters<typeof buildProspectQueue>[0]);
  }

  const { data: messages, error } = await supabase
    .from("campaign_messages")
    .select(`
      id, campaign_id, contact_id, prospect_id, wa_number_id, message_text,
      scheduled_at, recipient_phone,
      contacts(whatsapp_id),
      wa_numbers(phone_number_id, access_token, hourly_limit, daily_limit),
      campaigns(id, status, send_window_start, send_window_end, send_days, timezone,
                delay_between_messages_ms, deduplicate_global, campaign_type)
    `)
    .eq("status", "queued")
    .lte("scheduled_at", now)
    .not("wa_number_id", "is", null)
    .order("scheduled_at", { ascending: true })
    .limit(MAX_PER_RUN);

  if (error || !messages?.length) {
    await autoCompleteCampaigns();
    return stats;
  }

  const waNumberIds  = [...new Set((messages as Array<{ wa_number_id: string }>).map((m) => m.wa_number_id))];
  const capacities   = await loadWaNumberCapacities(waNumberIds);

  for (const msg of messages as unknown as QueuedMessage[]) {
    stats.processed++;

    const campaign = msg.campaigns;
    const toPhone  = msg.contacts?.whatsapp_id ?? msg.recipient_phone ?? null;

    if (!toPhone) {
      await supabase.from("campaign_messages").update({ status: "skipped" }).eq("id", msg.id);
      continue;
    }

    if (!["running", "scheduled"].includes(campaign?.status ?? "")) {
      await supabase.from("campaign_messages").update({ status: "skipped" }).eq("id", msg.id);
      continue;
    }

    if (!isWithinSendWindow(
      campaign.send_window_start ?? "09:00",
      campaign.send_window_end   ?? "20:00",
      campaign.send_days ?? ["Mon","Tue","Wed","Thu","Fri"],
      campaign.timezone ?? "UTC",
    )) { stats.throttled++; continue; }

    if (campaign.deduplicate_global && campaign.campaign_type !== "contact_list") {
      const already = await wasAlreadyContacted(toPhone, campaign.id);
      if (already) {
        await supabase.from("campaign_messages").update({ status: "skipped" }).eq("id", msg.id);
        stats.deduped++;
        continue;
      }
    }

    let cap = capacities.get(msg.wa_number_id);
    if (!cap || cap.available_hourly <= 0 || cap.available_daily <= 0) {
      // Try to find an alternative WA number with capacity
      const alt = [...capacities.values()].find(
        (c) => c.id !== msg.wa_number_id && c.available_daily > 0 && c.available_hourly > 0
      );
      if (!alt) { stats.throttled++; continue; }
      await supabase.from("campaign_messages")
        .update({ wa_number_id: alt.id })
        .eq("id", msg.id);
      cap = alt;
    }

    await supabase.from("campaign_messages").update({ status: "sending" }).eq("id", msg.id);

    const result = await sendWhatsApp(cap.phone_number_id, cap.access_token, toPhone, msg.message_text);

    if (result.success) {
      await supabase.from("campaign_messages").update({
        status: "sent",
        wa_message_id: result.wa_message_id,
        sent_at: new Date().toISOString(),
      }).eq("id", msg.id);

      cap.hourly_sent++;  cap.available_hourly--;
      cap.daily_sent++;   cap.available_daily--;
      await incrementThrottleCounter(msg.wa_number_id);
      await incrementDailyStat(msg.wa_number_id);

      await supabase.from("outreach_log").insert({
        phone_number:    toPhone,
        campaign_id:     msg.campaign_id,
        wa_number_id:    msg.wa_number_id,
        wa_message_id:   result.wa_message_id,
        message_text:    msg.message_text?.slice(0, 500),
        delivery_status: "sent",
        is_prospect:     campaign.campaign_type !== "contact_list",
      });

      await supabase.rpc("increment_campaign_stat", { p_campaign_id: msg.campaign_id, p_field: "sent_count" });
      stats.sent++;

      const delay = campaign.delay_between_messages_ms ?? 3000;
      if (delay > 0 && stats.sent < MAX_PER_RUN) {
        await new Promise((r) => setTimeout(r, Math.min(delay, 5000)));
      }
    } else {
      await supabase.from("campaign_messages").update({
        status: "failed",
        error_message: result.error?.slice(0, 500),
      }).eq("id", msg.id);

      await incrementDailyStat(msg.wa_number_id);
      await supabase.rpc("increment_campaign_stat", { p_campaign_id: msg.campaign_id, p_field: "failed_count" });
      await supabase.from("campaign_logs").insert({
        campaign_id: msg.campaign_id,
        level: "error",
        message: `Delivery failed to ${toPhone}`,
        meta: { error: result.error, message_id: msg.id },
      });
      stats.failed++;
    }
  }

  await autoCompleteCampaigns();
  return stats;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  try {
    const stats = await dispatchMessages();
    return new Response(JSON.stringify({ ok: true, stats }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("Dispatcher error:", err);
    return new Response(JSON.stringify({ ok: false, error: String(err) }), {
      status: 500, headers: { "Content-Type": "application/json" },
    });
  }
});
