// Supabase Edge Function: WhatsApp Webhook
// Deno runtime – replaces the Python/Flask backend.
// Deploy with: supabase functions deploy webhook

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// ─── Types ────────────────────────────────────────────────────────────────────

interface IntentResult {
  intent: string;
  entities: Record<string, unknown>;
}

interface Product {
  product_id: string;
  product_name: string;
  category: string;
  price: number;
  stock_quantity: number;
  description: string;
  keywords: string;
}

interface Order {
  id: string;
  order_id: string;
  whatsapp_id: string;
  product_id: string;
  product_name: string;
  price: number;
  order_date: string;
  status: string;
  estimated_delivery: string;
  shipping_address: string;
}

interface Session {
  state: string;
  session_data: {
    product_id?: string;
    product_name?: string;
    price?: number;
  };
}

// ─── Supabase client (service role bypasses RLS) ─────────────────────────────

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

// ─── Environment variables ─────────────────────────────────────────────────────

const VERIFY_TOKEN = Deno.env.get("VERIFY_TOKEN")!;
const APP_SECRET = Deno.env.get("APP_SECRET")!;
const ACCESS_TOKEN = Deno.env.get("WHATSAPP_ACCESS_TOKEN")!;
const PHONE_NUMBER_ID = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID")!;
const WHATSAPP_API_VERSION = Deno.env.get("WHATSAPP_API_VERSION") ?? "v19.0";
const MODELS_API_KEY = Deno.env.get("MODELS_API_KEY")!;
const MODELS_BASE_URL =
  Deno.env.get("MODELS_BASE_URL") ?? "https://models-six-beige.vercel.app/api/v1";
const MODELS_MODEL = "models/auto";
const MAX_HISTORY = 10;

// ─── Opt-out detection ────────────────────────────────────────────────────────

const OPT_OUT_KEYWORDS = [
  "stop", "unsubscribe", "opt out", "optout", "opt-out",
  "remove", "remove me", "cancel", "end", "quit",
  "no more", "don't contact", "do not contact",
];

function isOptOutMessage(text: string): boolean {
  const lower = text.toLowerCase().trim();
  return OPT_OUT_KEYWORDS.some(
    (kw) => lower === kw || lower.startsWith(kw + " ") || lower.endsWith(" " + kw),
  );
}

async function handleOptOut(whatsappId: string, _messageText: string): Promise<void> {
  try {
    const { data: contact } = await supabase
      .from("contacts")
      .select("id")
      .eq("whatsapp_id", whatsappId)
      .eq("opted_out", false)
      .maybeSingle();

    if (!contact) {
      await sendWhatsAppMessage(
        whatsappId,
        "You have been removed from our mailing list. Reply START to re-subscribe.",
      );
      return;
    }

    const contactId = contact.id;
    await supabase
      .from("contacts")
      .update({ opted_out: true, opted_out_at: new Date().toISOString() })
      .eq("id", contactId);

    // Cancel any queued campaign messages
    await supabase
      .from("campaign_messages")
      .update({ status: "skipped" })
      .eq("contact_id", contactId)
      .eq("status", "queued");

    // Log opt-out event
    await supabase.from("opt_out_events").insert({
      contact_id: contactId,
      reason: "user_reply",
    });

    await sendWhatsAppMessage(
      whatsappId,
      "You have been unsubscribed and will no longer receive marketing messages from us. Reply START to re-subscribe.",
    );
  } catch (err) {
    console.error("Opt-out handler error:", err);
  }
}

// ─── Signature validation ─────────────────────────────────────────────────────

async function validateSignature(
  payload: ArrayBuffer,
  signature: string,
): Promise<boolean> {
  if (!APP_SECRET) return true; // skip if not configured
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(APP_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBytes = await crypto.subtle.sign(
    "HMAC",
    key,
    payload,
  );
  const hex = Array.from(new Uint8Array(sigBytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return hex === signature;
}

// ─── WhatsApp message sender ──────────────────────────────────────────────────

async function sendWhatsAppMessage(
  to: string,
  text: string,
): Promise<void> {
  const url =
    `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${PHONE_NUMBER_ID}/messages`;
  await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ACCESS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body: text },
    }),
  });
}

// ─── LLM helpers ──────────────────────────────────────────────────────────────

async function llmChat(
  messages: { role: string; content: string }[],
  jsonMode = false,
): Promise<string> {
  const body: Record<string, unknown> = {
    model: MODELS_MODEL,
    messages,
    temperature: 0.3,
  };
  if (jsonMode) body.response_format = { type: "json_object" };

  const res = await fetch(`${MODELS_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${MODELS_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? "";
}

async function getIntent(
  userMessage: string,
  history: { role: string; content: string }[],
): Promise<IntentResult> {
  const systemPrompt = `You are an intelligent routing agent for an e-commerce WhatsApp bot.
Classify the user's latest query into ONE of:
'product_search', 'order_status', 'cancel_order', 'customer_support', 'order_placing', 'general_knowledge', 'unclassified'.

Extract relevant entities:
- product_search: 'keywords' (list of strings)
- order_status: 'order_id' (string)
- cancel_order: 'order_id' (string)
- customer_support: 'topic' (string)
- order_placing: 'product_name' or 'product_id', and 'quantity'

Respond ONLY with valid JSON: {"intent": "...", "entities": {...}}`;

  const messages = [
    { role: "system", content: systemPrompt },
    ...history,
    { role: "user", content: userMessage },
  ];

  try {
    const raw = await llmChat(messages, true);
    return JSON.parse(raw) as IntentResult;
  } catch {
    return { intent: "unclassified", entities: {} };
  }
}

async function getSupportAnswer(
  query: string,
  faqContent: string,
): Promise<string> {
  const systemPrompt = `You are a helpful customer support agent.
Using only the knowledge base below, answer the user's question.
If the answer is not in the knowledge base, say "I'm sorry, I don't have information on that topic. How else can I help?".

--- KNOWLEDGE BASE ---
${faqContent}
---------------------`;

  return await llmChat([
    { role: "system", content: systemPrompt },
    { role: "user", content: query },
  ]);
}

async function getGeneralAnswer(
  query: string,
  history: { role: string; content: string }[],
): Promise<string> {
  const systemPrompt =
    `You are a friendly assistant for an e-commerce store. For shopping questions, remind the user that you can help them search for products, check order status, or place orders. For general chat, respond naturally and briefly.`;

  return await llmChat([
    { role: "system", content: systemPrompt },
    ...history,
    { role: "user", content: query },
  ]);
}

// ─── Intent handlers ──────────────────────────────────────────────────────────

async function handleProductSearch(
  entities: Record<string, unknown>,
): Promise<string> {
  const keywords = (entities.keywords as string[]) ?? [];
  if (!keywords.length) {
    return "Please tell me what product you're looking for.";
  }

  const { data: products } = await supabase
    .from("products")
    .select("*")
    .gt("stock_quantity", 0);

  if (!products?.length) return "Sorry, no products are available right now.";

  const lower = keywords.map((k) => k.toLowerCase());
  const matches = (products as Product[]).filter((p) => {
    const haystack =
      `${p.product_name} ${p.keywords ?? ""} ${p.category ?? ""} ${p.description ?? ""}`.toLowerCase();
    return lower.every((kw) => haystack.includes(kw));
  });

  if (!matches.length) {
    return `Sorry, I couldn't find any products matching '${keywords.join(" ")}'.`;
  }

  const lines = ["Here's what I found:\n"];
  for (const p of matches.slice(0, 5)) {
    lines.push(
      `- ${p.product_name} (ID: ${p.product_id})\n  Price: $${p.price.toFixed(2)} (In Stock)`,
    );
  }
  lines.push("\nYou can place an order using the Product ID.");
  return lines.join("\n");
}

async function handleOrderStatus(
  entities: Record<string, unknown>,
  whatsappId: string,
): Promise<string> {
  const orderId = entities.order_id as string;
  if (!orderId) return "Please provide an order ID to check the status.";

  const { data: orders } = await supabase
    .from("orders")
    .select("*")
    .eq("order_id", orderId)
    .limit(1);

  if (!orders?.length) {
    return `Sorry, I couldn't find an order with the ID: ${orderId}.`;
  }
  const order = orders[0] as Order;
  if (order.whatsapp_id !== whatsappId) {
    return `Sorry, I couldn't find order ${orderId} associated with your account.`;
  }
  return `Order #${order.order_id} is currently '${order.status}'. Estimated delivery: ${order.estimated_delivery ?? "TBD"}.`;
}

async function handleOrderCancellation(
  entities: Record<string, unknown>,
  whatsappId: string,
): Promise<string> {
  const orderId = entities.order_id as string;
  if (!orderId) return "Please provide the order ID you wish to cancel.";

  const { data: orders } = await supabase
    .from("orders")
    .select("*")
    .eq("order_id", orderId)
    .limit(1);

  if (!orders?.length) {
    return `Sorry, I couldn't find an order with the ID: ${orderId}.`;
  }
  const order = orders[0] as Order;
  if (order.whatsapp_id !== whatsappId) {
    return `Sorry, I couldn't find order ${orderId} associated with your account.`;
  }
  if (["Pending", "Processing"].includes(order.status)) {
    const { error } = await supabase
      .from("orders")
      .update({ status: "Cancelled" })
      .eq("order_id", orderId);

    if (error) {
      return "I'm sorry, there was an error cancelling your order. Please contact support.";
    }
    return `Order #${orderId} has been successfully cancelled.`;
  }
  if (["Shipped", "Delivered"].includes(order.status)) {
    return `Sorry, order #${orderId} has already been '${order.status}' and cannot be cancelled.`;
  }
  return `Order #${orderId} is in a '${order.status}' state and cannot be cancelled.`;
}

async function handleOrderPlacingStart(
  entities: Record<string, unknown>,
  whatsappId: string,
): Promise<string> {
  const productId = (entities.product_id as string)?.toUpperCase();
  const productName = entities.product_name as string;

  let query = supabase.from("products").select("*");
  if (productId) {
    query = query.eq("product_id", productId);
  } else if (productName) {
    query = query.ilike("product_name", `%${productName}%`);
  } else {
    return "Sorry, I couldn't identify a product to order. Try searching for it first.";
  }

  const { data: products } = await query;

  if (!products?.length) {
    return "Sorry, I couldn't find a product matching your request. Please search for it first to get its ID.";
  }
  if (products.length > 1) {
    return "I found multiple matching products. Please be more specific or provide the product ID.";
  }
  const p = products[0] as Product;
  if (p.stock_quantity <= 0) {
    return `I'm sorry, but '${p.product_name}' is currently out of stock.`;
  }

  // Save session
  await supabase.from("user_sessions").upsert({
    whatsapp_id: whatsappId,
    state: "awaiting_order_confirmation",
    session_data: {
      product_id: p.product_id,
      product_name: p.product_name,
      price: p.price,
    },
    updated_at: new Date().toISOString(),
  });

  return `You want to order '${p.product_name}' for $${p.price.toFixed(2)}. Is that correct? (Reply 'yes' or 'no')`;
}

async function handleOrderConfirmation(
  userResponse: string,
  session: Session,
  whatsappId: string,
): Promise<string> {
  if (userResponse.toLowerCase().includes("yes")) {
    // Transition to address collection
    await supabase.from("user_sessions").update({
      state: "awaiting_shipping_address",
      updated_at: new Date().toISOString(),
    }).eq("whatsapp_id", whatsappId);
    return "Great! Please provide your full shipping address.";
  } else {
    await supabase.from("user_sessions").delete().eq(
      "whatsapp_id",
      whatsappId,
    );
    return "Okay, I've cancelled the order process. Is there anything else I can help with?";
  }
}

async function handleShippingAddress(
  address: string,
  sessionData: Session["session_data"],
  whatsappId: string,
): Promise<string> {
  // Generate new order ID
  const { data: lastOrder } = await supabase
    .from("orders")
    .select("order_id")
    .order("created_at", { ascending: false })
    .limit(1);

  let nextNum = 1001;
  if (lastOrder?.length) {
    const match = lastOrder[0].order_id.match(/(\d+)$/);
    if (match) nextNum = parseInt(match[1]) + 1;
  }
  const newOrderId = `ORD-${nextNum}`;
  const deliveryDate = new Date();
  deliveryDate.setDate(deliveryDate.getDate() + 5);

  const { error } = await supabase.from("orders").insert({
    order_id: newOrderId,
    whatsapp_id: whatsappId,
    product_id: sessionData.product_id,
    product_name: sessionData.product_name,
    price: sessionData.price,
    order_date: new Date().toISOString().split("T")[0],
    status: "Pending",
    estimated_delivery: deliveryDate.toISOString().split("T")[0],
    shipping_address: address,
  });

  // Clear session
  await supabase.from("user_sessions").delete().eq("whatsapp_id", whatsappId);

  if (error) {
    return "I'm sorry, there was a critical error placing your order. Please contact our support team.";
  }
  return `Thank you! Your order for '${sessionData.product_name}' has been placed. Order ID: ${newOrderId}. It will be shipped to: ${address}`;
}

// ─── Conversation history helpers ─────────────────────────────────────────────

async function getHistory(
  whatsappId: string,
): Promise<{ role: string; content: string }[]> {
  const { data } = await supabase
    .from("conversations")
    .select("role, content")
    .eq("whatsapp_id", whatsappId)
    .order("created_at", { ascending: true })
    .limit(MAX_HISTORY);

  return (data ?? []) as { role: string; content: string }[];
}

async function saveMessages(
  whatsappId: string,
  userMsg: string,
  botMsg: string,
): Promise<void> {
  await supabase.from("conversations").insert([
    { whatsapp_id: whatsappId, role: "user", content: userMsg },
    { whatsapp_id: whatsappId, role: "assistant", content: botMsg },
  ]);
}

// ─── Main message processor ───────────────────────────────────────────────────

async function processMessage(
  whatsappId: string,
  messageBody: string,
): Promise<void> {
  let replyMessage = "";

  try {
    if (isOptOutMessage(messageBody)) {
      await handleOptOut(whatsappId, messageBody);
      return;
    }

    // Check for active session
    const { data: sessionRows } = await supabase
      .from("user_sessions")
      .select("*")
      .eq("whatsapp_id", whatsappId)
      .limit(1);

    const session = sessionRows?.[0] as Session | undefined;

    if (session) {
      if (session.state === "awaiting_order_confirmation") {
        replyMessage = await handleOrderConfirmation(
          messageBody,
          session,
          whatsappId,
        );
      } else if (session.state === "awaiting_shipping_address") {
        replyMessage = await handleShippingAddress(
          messageBody,
          session.session_data,
          whatsappId,
        );
      } else {
        replyMessage = "Sorry, I encountered an unexpected state. Let's start over.";
        await supabase.from("user_sessions").delete().eq(
          "whatsapp_id",
          whatsappId,
        );
      }
    } else {
      // No session – classify intent
      const history = await getHistory(whatsappId);
      const intentData = await getIntent(messageBody, history);
      const { intent, entities } = intentData;

      switch (intent) {
        case "product_search":
          replyMessage = await handleProductSearch(entities);
          break;
        case "order_status":
          replyMessage = await handleOrderStatus(entities, whatsappId);
          break;
        case "cancel_order":
          replyMessage = await handleOrderCancellation(entities, whatsappId);
          break;
        case "customer_support": {
          const { data: faqRows } = await supabase
            .from("faq_items")
            .select("content");
          const faqContent = (faqRows ?? [])
            .map((r: { content: string }) => r.content)
            .join("\n\n");
          replyMessage = await getSupportAnswer(messageBody, faqContent);
          break;
        }
        case "order_placing":
          replyMessage = await handleOrderPlacingStart(entities, whatsappId);
          break;
        case "general_knowledge":
          replyMessage = await getGeneralAnswer(
            messageBody,
            await getHistory(whatsappId),
          );
          break;
        default:
          replyMessage =
            "I'm not sure how to help with that. You can ask me to search for products, check an order, or get support.";
      }
    }

    await sendWhatsAppMessage(whatsappId, replyMessage);
    await saveMessages(whatsappId, messageBody, replyMessage);
  } catch (err) {
    console.error("Error processing message:", err);
    // Clear any broken session
    await supabase.from("user_sessions").delete().eq("whatsapp_id", whatsappId);
    await sendWhatsAppMessage(
      whatsappId,
      "Sorry, something went wrong on my end. Please try again.",
    );
  }
}

// ─── Campaign opt-out handler ─────────────────────────────────────────────────
// Note: isOptOutMessage and handleOptOut are already defined above near the top
// of this file. The functions below (handleDeliveryStatuses, HTTP handler) use
// the versions defined there.  Nothing to re-declare here.

// ─── Campaign delivery status handler ────────────────────────────────────────

async function handleDeliveryStatuses(
  statuses: Record<string, unknown>[],
): Promise<void> {
  for (const status of statuses) {
    try {
      const waMessageId = status.id as string;
      const statusValue = status.status as string; // sent | delivered | read | failed

      if (!waMessageId || !["sent", "delivered", "read", "failed"].includes(statusValue)) continue;

      // Find campaign message by wa_message_id
      const { data: rows } = await supabase
        .from("campaign_messages")
        .select("id, campaign_id, status")
        .eq("wa_message_id", waMessageId)
        .limit(1);

      if (!rows?.length) continue;

      const row = rows[0] as { id: string; campaign_id: string; status: string };

      // Only advance status (never go backwards)
      const rank: Record<string, number> = { queued: 0, sent: 1, delivered: 2, read: 3, replied: 4, failed: -1 };
      const currentRank = rank[row.status] ?? 0;
      const newRank = rank[statusValue] ?? 0;
      if (statusValue !== "failed" && newRank <= currentRank) continue;

      const updateData: Record<string, string> = {
        status: statusValue,
        [`${statusValue}_at`]: new Date().toISOString(),
      };

      await supabase
        .from("campaign_messages")
        .update(updateData)
        .eq("id", row.id);

      // Increment campaign stat counter
      await supabase.rpc("increment_campaign_stat", {
        p_campaign_id: row.campaign_id,
        p_field: `${statusValue}_count`,
      });
    } catch (err) {
      console.error("Delivery status update error:", err);
    }
  }
}

// ─── HTTP handler ─────────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);

  // GET – webhook verification
  if (req.method === "GET") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");

    if (mode === "subscribe" && token === VERIFY_TOKEN) {
      return new Response(challenge, { status: 200 });
    }
    return new Response("Verification failed", { status: 403 });
  }

  // POST – incoming messages
  if (req.method === "POST") {
    const rawBody = await req.arrayBuffer();

    // Validate signature
    const sigHeader = req.headers.get("x-hub-signature-256") ?? "";
    const sig = sigHeader.startsWith("sha256=")
      ? sigHeader.slice(7)
      : sigHeader;
    const valid = await validateSignature(rawBody, sig);
    if (!valid) {
      return new Response("Invalid signature", { status: 403 });
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(new TextDecoder().decode(rawBody));
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    if (body.object !== "whatsapp_business_account") {
      return new Response("Not a WhatsApp event", { status: 404 });
    }

    try {
      const entry = (body.entry as Record<string, unknown>[])?.[0];
      const change = (entry?.changes as Record<string, unknown>[])?.[0];
      const value = change?.value as Record<string, unknown>;
      const messages = value?.messages as Record<string, unknown>[];
      const statuses = value?.statuses as Record<string, unknown>[];

      // Handle delivery status updates (for campaign messages)
      if (!messages?.length && statuses?.length) {
        EdgeRuntime.waitUntil(handleDeliveryStatuses(statuses));
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (!messages?.length) {
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const message = messages[0];
      const whatsappId = message.from as string;
      const text = (message.text as Record<string, unknown>)?.body as string;

      if (!whatsappId || !text) {
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Check opt-out keywords before normal processing
      const normalised = text.trim().toLowerCase();
      if (isOptOutMessage(normalised)) {
        EdgeRuntime.waitUntil(handleOptOut(whatsappId, text));
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Process asynchronously so we return 200 quickly to Meta
      EdgeRuntime.waitUntil(processMessage(whatsappId, text));
    } catch (err) {
      console.error("Webhook parse error:", err);
    }

    return new Response(JSON.stringify({ status: "ok" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  return new Response("Method Not Allowed", { status: 405 });
});
