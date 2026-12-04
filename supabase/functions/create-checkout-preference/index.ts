import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Método no permitido." }, 405);

  try {
    const authorization = req.headers.get("Authorization");
    if (!authorization?.startsWith("Bearer ")) return json({ error: "Iniciá sesión para continuar." }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const publishableKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const mpAccessToken = Deno.env.get("MERCADOPAGO_ACCESS_TOKEN") ?? "";
    if (!serviceRoleKey || !mpAccessToken || !publishableKey) {
      return json({ error: "El servicio de pagos todavía no está configurado." }, 503);
    }

    const userClient = createClient(supabaseUrl, publishableKey, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: { user }, error: userError } = await userClient.auth.getUser();
    if (userError || !user) return json({ error: "Sesión inválida. Volvé a ingresar." }, 401);

    const body = await req.json();
    const planCode = String(body.plan_code ?? "");
    const billingCycle = String(body.billing_cycle ?? "");
    // Empresa todavía no está disponible: bloquear también en el servidor.
    if (!["inicial", "profesional"].includes(planCode) ||
        !["monthly", "annual"].includes(billingCycle)) {
      return json({ error: "Este plan todavía no está disponible o el período de pago es inválido." }, 400);
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: plan, error: planError } = await admin
      .from("plans")
      .select("id, code, name, monthly_price_ars, annual_price_ars, is_active")
      .eq("code", planCode)
      .eq("is_active", true)
      .single();

    if (planError || !plan) return json({ error: "No encontramos ese plan activo." }, 404);
    const amount = Number(billingCycle === "annual" ? plan.annual_price_ars : plan.monthly_price_ars);
    if (!Number.isFinite(amount) || amount <= 0) return json({ error: "El precio del plan no es válido." }, 500);

    // Reserva transaccional: serializa solicitudes concurrentes del mismo usuario.
    const { data: reservation, error: reservationError } = await admin.rpc("reserve_obracontrol_payment", {
      p_user_id: user.id,
      p_plan_id: plan.id,
      p_billing_cycle: billingCycle,
      p_amount: amount,
    });
    if (reservationError || !reservation) {
      console.error("No se pudo reservar el cobro:", reservationError);
      return json({ error: "No pudimos reservar el pago. Intentá nuevamente." }, 500);
    }
    if (reservation.conflict) {
      return json({
        error: "Ya tenés otro pago pendiente. Finalizalo antes de iniciar una compra diferente.",
        pending_plan: reservation.pending_plan_code,
        pending_cycle: reservation.pending_billing_cycle,
      }, 409);
    }
    const billing = { id: String(reservation.billing_id) };
    if (reservation.checkout_url) {
      return json({ checkout_url: String(reservation.checkout_url), reused: true });
    }

    const productionUrl = "https://obracontrol-pearl.vercel.app";
    const requestOrigin = req.headers.get("Origin") ?? "";
    let appUrl = productionUrl;
    try {
      const originUrl = new URL(requestOrigin);
      const isProduction = originUrl.protocol === "https:" &&
        originUrl.hostname === "obracontrol-pearl.vercel.app";
      const isProjectPreview = originUrl.protocol === "https:" &&
        /^obracontrol-[a-z0-9-]+-obracontrol-app-2787\.vercel\.app$/.test(originUrl.hostname);
      if (isProduction || isProjectPreview) appUrl = originUrl.origin;
    } catch {
      // Origen ausente o no reconocido: usar el dominio productivo.
    }

    const cycleLabel = billingCycle === "annual" ? "anual (12 meses)" : "mensual";
    const amountText = amount.toFixed(2);
    const orderBody = {
      type: "online",
      processing_mode: "manual",
      capture_mode: "automatic_async",
      total_amount: amountText,
      external_reference: billing.id,
      description: "Suscripción de acceso a la plataforma ObraControl",
      payer: { email: user.email },
      items: [{
        external_code: plan.code,
        title: "ObraControl - Plan " + plan.name + " " + cycleLabel,
        description: "Suscripción de acceso a la plataforma ObraControl",
        quantity: 1,
        unit_price: amountText,
      }],
      config: {
        online: {
          success_url: appUrl + "/?payment=success",
          failure_url: appUrl + "/?payment=failure",
          pending_url: appUrl + "/?payment=pending",
          auto_return: "approved",
        },
      },
    };

    const mpResponse = await fetch("https://api.mercadopago.com/v1/orders", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + mpAccessToken,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Idempotency-Key": billing.id,
      },
      body: JSON.stringify(orderBody),
    });
    const mpData = await mpResponse.json();

    if (!mpResponse.ok || !mpData.checkout_url || !mpData.id) {
      console.error("Mercado Pago rechazó la order:", mpData);
      await admin.from("billing_payments")
        .update({ status: "failed", updated_at: new Date().toISOString() })
        .eq("id", billing.id);
      return json({ error: "Mercado Pago no pudo iniciar el checkout. Revisá la configuración e intentá otra vez." }, 502);
    }

    const { error: updateError } = await admin.from("billing_payments")
      .update({
        provider_order_id: String(mpData.id),
        external_reference: billing.id,
        checkout_url: String(mpData.checkout_url),
        updated_at: new Date().toISOString(),
      })
      .eq("id", billing.id)
      .eq("status", "pending");

    if (updateError) {
      console.error("No se pudo guardar la order:", updateError);
      return json({ error: "El pago se creó, pero no pudimos guardar su referencia. Contactá soporte." }, 500);
    }

    return json({ checkout_url: mpData.checkout_url });
  } catch (error) {
    console.error("Error create-checkout-preference (Orders API):", error);
    return json({ error: "Ocurrió un error al preparar el pago." }, 500);
  }
});
