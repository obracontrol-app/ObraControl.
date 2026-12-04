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

  // Formato de firma HMAC publicado por Mercado Pago para notificaciones.
  const manifest = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`;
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
    if (eventType && eventType !== "payment") return json({ received: true });
    if (!dataId) return json({ error: "Falta el ID del pago." }, 400);

    const mpToken = Deno.env.get("MERCADOPAGO_ACCESS_TOKEN") ?? "";
    const webhookSecret = Deno.env.get("MERCADOPAGO_WEBHOOK_SECRET") ?? "";
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!mpToken || !webhookSecret || !serviceRoleKey) {
      console.error("Faltan secretos para procesar el webhook.");
      return json({ error: "Webhook no configurado." }, 503);
    }

    const valid = await verifySignature(req, dataId, webhookSecret);
    if (!valid) return json({ error: "Firma inválida." }, 401);

    const paymentResponse = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(dataId)}`, {
      headers: { Authorization: `Bearer ${mpToken}` },
    });
    const payment = await paymentResponse.json();
    if (!paymentResponse.ok) {
      console.error("No se pudo consultar el pago en Mercado Pago:", payment);
      return json({ error: "No se pudo verificar el pago." }, 502);
    }

    const billingId = String(payment.external_reference ?? "");
    if (!billingId) return json({ error: "El pago no tiene referencia interna." }, 400);

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: billing, error: billingError } = await admin
      .from("billing_payments")
      .select("id,user_id,plan_id,billing_cycle,amount_ars,status")
      .eq("id", billingId)
      .single();

    if (billingError || !billing) return json({ error: "No encontramos el cobro asociado." }, 404);

    // El webhook puede repetirse. Nunca extender dos veces un período ya acreditado.
    if (billing.status === "approved") return json({ received: true, already_processed: true });

    const amountMatches = Math.abs(Number(payment.transaction_amount) - Number(billing.amount_ars)) < 0.01;
    if (payment.currency_id !== "ARS" || !amountMatches) {
      console.error("Importe o moneda no coinciden con el registro interno.", {
        paymentId: dataId,
        paymentAmount: payment.transaction_amount,
        expectedAmount: billing.amount_ars,
        currency: payment.currency_id,
      });
      return json({ error: "El importe o la moneda no coinciden." }, 409);
    }

    if (payment.status !== "approved") {
      const status = payment.status === "rejected" ? "rejected" :
        payment.status === "cancelled" ? "cancelled" : "pending";
      await admin.from("billing_payments")
        .update({
          provider_payment_id: dataId,
          status,
          updated_at: new Date().toISOString(),
        })
        .eq("id", billing.id);
      return json({ received: true, payment_status: status });
    }

    const now = new Date();
    const { data: currentSub } = await admin.from("subscriptions")
      .select("id,current_period_end")
      .eq("user_id", billing.user_id)
      .maybeSingle();

    const currentEnd = currentSub?.current_period_end ? new Date(currentSub.current_period_end) : now;
    const startFrom = currentEnd > now ? currentEnd : now;
    const newEnd = new Date(startFrom);
    if (billing.billing_cycle === "annual") newEnd.setUTCMonth(newEnd.getUTCMonth() + 12);
    else newEnd.setUTCMonth(newEnd.getUTCMonth() + 1);

    const { error: paymentUpdateError } = await admin.from("billing_payments")
      .update({
        provider_payment_id: dataId,
        status: "approved",
        paid_at: now.toISOString(),
        updated_at: now.toISOString(),
      })
      .eq("id", billing.id)
      .neq("status", "approved");

    if (paymentUpdateError) {
      console.error("No se pudo acreditar el pago:", paymentUpdateError);
      return json({ error: "No se pudo registrar el pago." }, 500);
    }

    const subscriptionData = {
      plan_id: billing.plan_id,
      status: "active",
      started_at: now.toISOString(),
      current_period_end: newEnd.toISOString(),
      trial_ends_at: null,
      legacy_until: null,
      updated_at: now.toISOString(),
    };

    let subscriptionError;
    if (currentSub?.id) {
      const result = await admin.from("subscriptions")
        .update(subscriptionData)
        .eq("id", currentSub.id);
      subscriptionError = result.error;
    } else {
      const result = await admin.from("subscriptions")
        .insert({ user_id: billing.user_id, ...subscriptionData });
      subscriptionError = result.error;
    }

    if (subscriptionError) {
      console.error("El pago quedó aprobado pero no se pudo activar la suscripción:", subscriptionError);
      // Se responde 500 para que Mercado Pago reintente la notificación.
      return json({ error: "Pago aprobado; activación pendiente de reintento." }, 500);
    }

    return json({ received: true, activated: true });
  } catch (error) {
    console.error("Error mercadopago-webhook:", error);
    return json({ error: "Error interno del webhook." }, 500);
  }
});
