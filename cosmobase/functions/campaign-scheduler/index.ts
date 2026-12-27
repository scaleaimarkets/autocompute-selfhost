// Supabase Edge Function: Campaign Scheduler (Autonomous Lifecycle Manager)
// POST /functions/v1/campaign-scheduler
//
// This function runs on a schedule (e.g., every minute via external cron or
// Supabase pg_cron). It manages the full autonomous lifecycle of campaigns:
//
//  1. ACTIVATE:  Scheduled campaigns whose start time has passed → running
//  2. PAUSE:     Running campaigns outside their send window → (remain running,
//               dispatcher handles window checks; logs the pause event)
//  3. RESUME:    Paused campaigns back within their window → running
//  4. COMPLETE:  Campaigns with no remaining queued/sending messages → completed
//  5. EXPIRE:    Campaigns past their scheduled_end → completed/failed
//  6. RETRY:     Failed messages within retry window → re-queue them
//  7. WA HEALTH: Deactivate WA numbers that have hit daily limits
//  8. STATS:     Refresh campaign stats from campaign_messages counts
//  9. DISPATCH:  Trigger the dispatcher after lifecycle updates

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const DISPATCHER_URL = `${Deno.env.get("SUPABASE_URL")}/functions/v1/campaign-dispatcher`;
const MAX_RETRIES    = 3;
const RETRY_DELAY_MS = 30 * 60 * 1000; // retry failed messages after 30 min

// ─── Step 1: Activate scheduled campaigns ────────────────────────────────────

async function activateScheduledCampaigns(): Promise<number> {
  const { data, error } = await supabase
    .from("campaigns")
    .update({ status: "running" })
    .eq("status", "scheduled")
    .lte("scheduled_start", new Date().toISOString())
    .select("id, name");

  if (error) { console.error("Activate error:", error); return 0; }

  for (const c of data ?? []) {
    await supabase.from("campaign_logs").insert({
      campaign_id: c.id, level: "info",
      message: `Campaign activated: ${c.name}`,
    });
  }

  return data?.length ?? 0;
}

// ─── Step 2: Expire campaigns past their end date ─────────────────────────────

async function expireCampaigns(): Promise<number> {
  const { data } = await supabase
    .from("campaigns")
    .update({ status: "completed" })
    .in("status", ["running", "scheduled", "paused"])
    .not("scheduled_end", "is", null)
    .lt("scheduled_end", new Date().toISOString())
    .select("id, name");

  for (const c of data ?? []) {
    // Mark any remaining queued messages as skipped
    await supabase
      .from("campaign_messages")
      .update({ status: "skipped" })
      .eq("campaign_id", c.id)
      .eq("status", "queued");

    await supabase.from("campaign_logs").insert({
      campaign_id: c.id, level: "info",
      message: `Campaign expired past scheduled_end: ${c.name}`,
    });
  }

  return data?.length ?? 0;
}

// ─── Step 3: Auto-complete campaigns with no remaining messages ───────────────

async function autoCompleteCampaigns(): Promise<number> {
  const { data: running } = await supabase
    .from("campaigns")
    .select("id, name")
    .eq("status", "running");

  let completed = 0;
  for (const c of running ?? []) {
    const { count } = await supabase
      .from("campaign_messages")
      .select("*", { count: "exact", head: true })
      .eq("campaign_id", c.id)
      .in("status", ["queued", "sending"]);

    if ((count ?? 0) === 0) {
      // Check if at least some were sent (not just an empty campaign)
      const { count: sentCount } = await supabase
        .from("campaign_messages")
        .select("*", { count: "exact", head: true })
        .eq("campaign_id", c.id)
        .eq("status", "sent");

      await supabase
        .from("campaigns")
        .update({ status: "completed" })
        .eq("id", c.id);

      await supabase.from("campaign_logs").insert({
        campaign_id: c.id, level: "info",
        message: `Campaign completed. Messages sent: ${sentCount ?? 0}`,
      });
      completed++;
    }
  }
  return completed;
}

// ─── Step 4: Retry failed messages ───────────────────────────────────────────

async function retryFailedMessages(): Promise<number> {
  const retryAfter = new Date(Date.now() - RETRY_DELAY_MS).toISOString();

  // Find failed messages that haven't exceeded MAX_RETRIES
  const { data: failed } = await supabase
    .from("campaign_messages")
    .select("id, campaign_id, retry_count")
    .eq("status", "failed")
    .lt("retry_count", MAX_RETRIES)
    .lte("updated_at", retryAfter)
    .limit(100);

  if (!failed?.length) return 0;

  for (const msg of failed) {
    await supabase
      .from("campaign_messages")
      .update({
        status:       "queued",
        retry_count:  (msg.retry_count ?? 0) + 1,
        error_message: null,
        scheduled_at: new Date(Date.now() + 60000).toISOString(), // 1 min from now
      })
      .eq("id", msg.id);
  }

  return failed.length;
}

// ─── Step 5: Check WA number health ──────────────────────────────────────────

async function checkWaNumberHealth(): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);

  // Find numbers that have hit their daily limit
  const { data: stats } = await supabase
    .from("wa_number_daily_stats")
    .select("wa_number_id, messages_sent, wa_numbers(daily_limit, label)")
    .eq("stat_date", today);

  for (const stat of stats ?? []) {
    const limit = (stat.wa_numbers as { daily_limit: number; label: string } | null)?.daily_limit ?? 250;
    if (stat.messages_sent >= limit) {
      // Log but don't deactivate – daily limit should auto-reset next day
      console.log(`WA number ${stat.wa_number_id} hit daily limit (${stat.messages_sent}/${limit})`);
    }
  }
}

// ─── Step 6: Refresh campaign stats ──────────────────────────────────────────

async function refreshCampaignStats(): Promise<void> {
  const { data: campaigns } = await supabase
    .from("campaigns")
    .select("id")
    .in("status", ["running", "completed"]);

  for (const c of campaigns ?? []) {
    const counts = await Promise.all([
      supabase.from("campaign_messages").select("*", { count: "exact", head: true }).eq("campaign_id", c.id).eq("status", "sent"),
      supabase.from("campaign_messages").select("*", { count: "exact", head: true }).eq("campaign_id", c.id).eq("status", "delivered"),
      supabase.from("campaign_messages").select("*", { count: "exact", head: true }).eq("campaign_id", c.id).eq("status", "failed"),
      supabase.from("campaign_messages").select("*", { count: "exact", head: true }).eq("campaign_id", c.id).eq("status", "read"),
    ]);

    await supabase.from("campaigns").update({
      sent_count:      counts[0].count ?? 0,
      delivered_count: counts[1].count ?? 0,
      failed_count:    counts[2].count ?? 0,
      read_count:      counts[3].count ?? 0,
      updated_at:      new Date().toISOString(),
    }).eq("id", c.id);
  }
}

// ─── Step 7: Trigger dispatcher ───────────────────────────────────────────────

async function triggerDispatcher(): Promise<void> {
  try {
    await fetch(DISPATCHER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
        "Content-Type": "application/json",
      },
    });
  } catch (err) {
    console.error("Failed to trigger dispatcher:", err);
  }
}

// ─── HTTP Handler ─────────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  try {
    const [activated, expired, completed, retried] = await Promise.all([
      activateScheduledCampaigns(),
      expireCampaigns(),
      autoCompleteCampaigns(),
      retryFailedMessages(),
    ]);

    await checkWaNumberHealth();
    await refreshCampaignStats();

    // Fire-and-forget dispatcher trigger
    triggerDispatcher().catch((e) => console.error("Dispatcher trigger error:", e));

    return new Response(
      JSON.stringify({ ok: true, lifecycle: { activated, expired, completed, retried } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  } catch (err) {
    console.error("Scheduler error:", err);
    return new Response(JSON.stringify({ ok: false, error: String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
