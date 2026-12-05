import { createClient } from "npm:@supabase/supabase-js@2";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifySignature(req: Request, dataId: string, secret: string) {
  const signature = req.headers.get("x-signature") ?? "";
  const requestId = req.headers.get("x-request-id") ?? "";
  const parts = Object.fromEntries(signature.split(",").map((part) => {
    const [key, ...rest] = part.trim().split("=");
    return [key, rest.join("=")];
  }));
  const ts = parts.ts;
  const received = parts.v1;
  if (!ts || !received || !requestId || !dataId) return false;

  const manifest = "id:" + dataId.toLowerCase() + ";request-id:" + requestId + ";ts:" + ts + ";";
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(manifest));
  const expected = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return safeEqual(expected, received);
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Método no permitido." }, 405);

  try {
    const url = new URL(req.url);
    const body = await req.json().catch(() => ({}));
    const dataId = String(url.searchParams.get("data.id") ?? body?.data?.id ?? "");
    const eventType = String(url.searchParams.get("type") ?? body?.type ?? "");
    if (eventType && !["order", "orders", "orders_v2"].includes(eventType)) return json({ received: true, ignored: true });
    if (!dataId) return json({ error: "Falta el ID de la order." }, 400);

    const mpToken = Deno.env.get("MERCADOPAGO_ACCESS_TOKEN") ?? "";
    const webhookSecret = Deno.env.get("MERCADOPAGO_WEBHOOK_SECRET") ?? "";
    const expectedLiveMode = Deno.env.get("MERCADOPAGO_EXPECT_LIVE_MODE") ?? "";
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!mpToken || !webhookSecret || !serviceRoleKey || !["true", "false"].includes(expectedLiveMode)) {
      console.error("Faltan secretos para procesar el webhook.");
      return json({ error: "Webhook no configurado." }, 503);
    }

    const valid = await verifySignature(req, dataId, webhookSecret);
    if (!valid) return json({ error: "Firma inválida." }, 401);

    const orderResponse = await fetch("https://api.mercadopago.com/v1/orders/" + encodeURIComponent(dataId), {
      headers: { Authorization: "Bearer " + mpToken, Accept: "application/json" },
    });
    const order = await orderResponse.json();
    if (!orderResponse.ok) {
      console.error("No se pudo consultar la order en Mercado Pago:", order);
      return json({ error: "No se pudo verificar la order." }, 502);
    }

    if (String(order.live_mode) !== expectedLiveMode) {
      console.error("La order pertenece a un ambiente distinto del configurado.", {
        orderLiveMode: order.live_mode, expectedLiveMode,
      });
      return json({ error: "El ambiente de la order no coincide con la configuración." }, 409);
    }

    const billingId = String(order.external_reference ?? "");
    if (!billingId) return json({ error: "La order no tiene referencia interna." }, 400);

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: billing, error: billingError } = await admin
      .from("billing_payments")
      .select("id,user_id,plan_id,billing_cycle,amount_ars,status,provider_order_id")
      .eq("id", billingId)
      .single();

    if (billingError || !billing) return json({ error: "No encontramos el cobro asociado." }, 404);
    if (billing.provider_order_id && billing.provider_order_id !== dataId) {
      return json({ error: "La order no coincide con el cobro interno." }, 409);
    }

    const transactions = Array.isArray(order.transactions?.payments) ? order.transactions.payments : [];
    const successfulTransaction = transactions.find((item: any) =>
      item.status === "processed" || item.status === "approved"
    );
    const transactionId = successfulTransaction?.id ? String(successfulTransaction.id) : null;
    const orderStatus = String(order.status ?? "");
    const orderDetail = String(order.status_detail ?? "");
    const currency = String(order.currency ?? order.currency_id ?? body?.data?.currency_id ?? "");
    const paidAmount = Number(order.total_paid_amount ?? 0);
    const expectedAmount = Number(billing.amount_ars);

    // Los reembolsos totales o parciales se registran y requieren revisión administrativa.
    if (orderStatus === "refunded" || orderDetail === "partially_refunded") {
      const refundStatus = orderStatus === "refunded" ? "refunded" : "partially_refunded";
      const { error: refundError } = await admin.from("billing_payments")
        .update({
          provider_order_id: dataId,
          provider_payment_id: transactionId,
          status: refundStatus,
          updated_at: new Date().toISOString(),
        })
        .eq("id", billing.id);
      if (refundError) {
        console.error("No se pudo registrar el reembolso:", refundError);
        return json({ error: "No se pudo registrar el reembolso." }, 500);
      }
      console.warn("Reembolso total o parcial recibido; requiere revisión administrativa.", {
        billingId: billing.id, orderId: dataId, transactionId,
      });
      return json({ received: true, order_status: orderStatus, manual_review_required: true });
    }

    if (billing.status === "approved") {
      return json({ received: true, already_processed: true });
    }

    const amountMatches = Math.abs(paidAmount - expectedAmount) < 0.01;
    if (currency !== "ARS" || !amountMatches) {
      // Una order aún no procesada puede informar total_paid_amount = 0; solo validar
      // importes al acreditar un estado final procesado.
      if (orderStatus === "processed") {
        console.error("Importe o moneda no coinciden con el registro interno.", {
          orderId: dataId, paidAmount, expectedAmount, currency,
        });
        return json({ error: "El importe o la moneda no coinciden." }, 409);
      }
    }

    if (orderStatus !== "processed") {
      const status = orderStatus === "failed" ? "rejected" :
        orderStatus === "canceled" || orderStatus === "cancelled" ? "cancelled" :
        orderStatus === "refunded" ? "refunded" : "pending";
      const { error: updateError } = await admin.from("billing_payments")
        .update({
          provider_order_id: dataId,
          provider_payment_id: transactionId,
          status,
          updated_at: new Date().toISOString(),
        })
        .eq("id", billing.id);
      if (updateError) return json({ error: "No se pudo actualizar el estado del cobro." }, 500);
      return json({ received: true, order_status: orderStatus, payment_status: status });
    }

    if (!transactionId) {
      console.error("La order figura procesada pero no incluye una transacción identificable.", { orderId: dataId });
      return json({ error: "La order no incluye una transacción válida." }, 409);
    }

    const { data: activation, error: activationError } = await admin.rpc("apply_obracontrol_payment", {
      p_billing_id: billing.id,
      p_provider_payment_id: transactionId,
      p_amount: paidAmount,
      p_currency: currency,
    });

    if (activationError) {
      console.error("No se pudo acreditar el pago de forma atómica:", activationError);
      return json({ error: "No se pudo activar la suscripción; Mercado Pago podrá reintentar." }, 500);
    }

    if (activation?.already_processed) {
      return json({ received: true, already_processed: true });
    }

    const { error: orderUpdateError } = await admin.from("billing_payments")
      .update({ provider_order_id: dataId, updated_at: new Date().toISOString() })
      .eq("id", billing.id);
    if (orderUpdateError) {
      console.error("La suscripción se acreditó, pero no se guardó el ID de order:", orderUpdateError);
      return json({ error: "Pago acreditado; no se pudo guardar el ID de order." }, 500);
    }

    return json({ received: true, activated: true });
  } catch (error) {
    console.error("Error mercadopago-webhook:", error);
    return json({ error: "Error interno del webhook." }, 500);
  }
});
