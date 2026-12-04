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
    // Rechazar eventos que no pertenezcan al checkout de esta integración.
    if (payment.metadata?.billing_id && String(payment.metadata.billing_id) !== billingId) {
      return json({ error: "La referencia del pago no coincide con sus metadatos." }, 409);
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: billing, error: billingError } = await admin
      .from("billing_payments")
      .select("id,user_id,plan_id,billing_cycle,amount_ars,status")
      .eq("id", billingId)
      .single();

    if (billingError || !billing) return json({ error: "No encontramos el cobro asociado." }, 404);

    // Los reembolsos se registran y requieren revisión administrativa.
    // No cancelamos automáticamente el acceso porque el usuario podría tener otro período pago.
    if (payment.status === "refunded") {
      const { error: refundError } = await admin.from("billing_payments")
        .update({
          provider_payment_id: dataId,
          status: "refunded",
          updated_at: new Date().toISOString(),
        })
        .eq("id", billing.id);
      if (refundError) {
        console.error("No se pudo registrar el reembolso:", refundError);
        return json({ error: "No se pudo registrar el reembolso." }, 500);
      }
      console.warn("Reembolso recibido; requiere revisión administrativa.", { billingId: billing.id, paymentId: dataId });
      return json({ received: true, payment_status: "refunded", manual_review_required: true });
    }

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

    const { data: activation, error: activationError } = await admin.rpc("apply_obracontrol_payment", {
      p_billing_id: billing.id,
      p_provider_payment_id: dataId,
      p_amount: Number(payment.transaction_amount),
      p_currency: String(payment.currency_id ?? ""),
    });

    if (activationError) {
      console.error("No se pudo acreditar el pago de forma atómica:", activationError);
      return json({ error: "No se pudo activar la suscripción; el proveedor podrá reintentar." }, 500);
    }

    if (activation?.already_processed) {
      return json({ received: true, already_processed: true });
    }

    return json({ received: true, activated: true });
  } catch (error) {
    console.error("Error mercadopago-webhook:", error);
    return json({ error: "Error interno del webhook." }, 500);
  }
});
