import { NextResponse, after } from "next/server";

import { createAdminClient } from "@/lib/supabase/admin";
import { trackEventSchema } from "@/lib/validations/track";
import { isRateLimited } from "@/lib/rate-limit";
import { sendMetaEvent, isMetaInternalOnlyEvent } from "@/lib/meta/capi";
import { buildFbc } from "@/lib/meta/capi-payload";
import { sendGa4Event } from "@/lib/ga4/measurement-protocol";
import { resolveCorsOrigin, corsHeaders } from "@/lib/cors";
import type { Offer } from "@/lib/types/offer";

export const runtime = "nodejs";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getClientIp(request: Request): string | null {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]!.trim();
  return request.headers.get("x-real-ip");
}

export async function OPTIONS(request: Request) {
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders(request.headers.get("origin")),
  });
}

export async function POST(request: Request) {
  const ip = getClientIp(request);

  if (ip && isRateLimited(ip)) {
    return NextResponse.json({ ok: false, error: "rate_limited" }, { status: 429 });
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
  }

  const parsed = trackEventSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid_payload" }, { status: 400 });
  }

  const input = parsed.data;

  let offer: Offer | null = null;
  try {
    const supabase = createAdminClient();

    // ilike (case-insensitive) — evita que um data-offer com maiúscula
    // diferente do slug cadastrado derrube o evento silenciosamente (o
    // beacon do track.js nunca lê a resposta, então um 404 aqui é invisível
    // no navegador).
    const { data: offerRow } = await supabase
      .from("offers")
      .select("*")
      .ilike("slug", input.offer_slug)
      .eq("active", true)
      .maybeSingle();
    offer = offerRow as Offer | null;

    if (!offer) {
      console.warn("[api/track] offer_not_found", { slug: input.offer_slug, ip });
      return NextResponse.json({ ok: false, error: "offer_not_found" }, { status: 404 });
    }

    const origin = request.headers.get("origin");
    const allowedOrigin = resolveCorsOrigin(origin, offer.domain);
    const headers = corsHeaders(allowedOrigin);

    const userAgent = request.headers.get("user-agent");
    const geoCity = request.headers.get("x-vercel-ip-city");
    const geoRegion = request.headers.get("x-vercel-ip-country-region");
    const geoCountry = request.headers.get("x-vercel-ip-country");

    const eventTime = Math.floor(Date.now() / 1000);
    // fbc/fbp efetivos: o que veio no evento, senão o já guardado do
    // visitante; sem _fbc mas com fbclid, monta no formato da Meta.
    // É isso que o Purchase depois reaproveita do visitante, então
    // gravar certo aqui melhora o match dos dois eventos.
    const incomingFbc = buildFbc(input.fbc, input.fbclid, eventTime);

    const { data: existingVisitor } = await supabase
      .from("visitors")
      .select("id, fbp, fbc, fbclid, ga_client_id")
      .eq("id", input.visitor_id)
      .maybeSingle();

    const effectiveFbp = input.fbp || existingVisitor?.fbp || null;
    const effectiveFbc =
      incomingFbc ||
      existingVisitor?.fbc ||
      buildFbc(null, existingVisitor?.fbclid, eventTime);

    if (!existingVisitor) {
      await supabase.from("visitors").insert({
        id: input.visitor_id,
        offer_id: offer.id,
        utm_source: input.utm_source,
        utm_medium: input.utm_medium,
        utm_campaign: input.utm_campaign,
        utm_content: input.utm_content,
        utm_term: input.utm_term,
        fbclid: input.fbclid,
        fbp: effectiveFbp,
        fbc: effectiveFbc,
        ga_client_id: input.ga_client_id,
        referrer: input.referrer,
        landing_page: input.landing_page,
        ip,
        user_agent: userAgent,
        city: geoCity ? decodeURIComponent(geoCity) : null,
        region: geoRegion ? decodeURIComponent(geoRegion) : null,
        country: geoCountry,
        device_type: input.device_type,
      });
    } else {
      const updates: Record<string, unknown> = { last_seen_at: new Date().toISOString() };
      // Atualiza quando muda (novo clique em anúncio gera novo _fbc;
      // guardar só o primeiro envelhecia a atribuição do Purchase).
      if (effectiveFbp && effectiveFbp !== existingVisitor.fbp) updates.fbp = effectiveFbp;
      if (effectiveFbc && effectiveFbc !== existingVisitor.fbc) updates.fbc = effectiveFbc;
      if (input.fbclid && input.fbclid !== existingVisitor.fbclid) {
        updates.fbclid = input.fbclid;
      }
      if (!existingVisitor.ga_client_id && input.ga_client_id) {
        updates.ga_client_id = input.ga_client_id;
      }
      await supabase.from("visitors").update(updates).eq("id", input.visitor_id);
    }

    // Reentrega do mesmo evento (retry de beacon/fetch) com o mesmo
    // event_id não grava nem reenvia: o event_id é a chave de dedup
    // com o pixel, e duplicar a linha inflava o funil interno. Só
    // consulta com UUID até a migration 0021 (events.event_id text)
    // ser aplicada — com id não-UUID a consulta daria erro de tipo e
    // a dedup fica só na Meta, que é onde ela importa pra conversão.
    if (UUID_RE.test(input.event_id)) {
      const { data: duplicate } = await supabase
        .from("events")
        .select("id")
        .eq("offer_id", offer.id)
        .eq("event_name", input.event_name)
        .eq("event_id", input.event_id)
        .maybeSingle();
      if (duplicate) {
        return NextResponse.json({ ok: true, deduplicated: true }, { headers });
      }
    }

    const { data: insertedEvent } = await supabase
      .from("events")
      .insert({
        visitor_id: input.visitor_id,
        offer_id: offer.id,
        event_name: input.event_name,
        event_id: input.event_id,
        page_url: input.page_url,
        utm_source: input.utm_source,
        utm_medium: input.utm_medium,
        utm_campaign: input.utm_campaign,
        utm_content: input.utm_content,
        utm_term: input.utm_term,
      })
      .select("id")
      .single();

    const eventRowId = insertedEvent?.id as string | undefined;
    const { email, phone, ...customData } = input.custom_data ?? {};
    // Scroll50/Scroll90/PageDuration: métrica interna (banco + GA4),
    // nunca Meta. sendMetaEvent também barra, mas aqui nem chama.
    const metaInternalOnly = isMetaInternalOnlyEvent(input.event_name);

    // Responde rápido ao navegador; Meta CAPI + GA4 são enviados depois,
    // sem atrasar o beacon do track.js.
    after(async () => {
      const [metaResult, ga4Result] = await Promise.all([
        metaInternalOnly
          ? Promise.resolve({
              status: "skipped" as const,
              response: {
                reason: `Evento interno ${input.event_name} não é enviado à Meta`,
              },
              request: null,
            })
          : sendMetaEvent({
              offer: offer as Offer,
              eventName: input.event_name,
              // Mesmo event_id que o pixel usou no navegador (ViewContent
              // etc.) — repassado verbatim pra Meta deduplicar.
              eventId: input.event_id,
              eventTime,
              eventSourceUrl: input.page_url,
              clientIpAddress: ip,
              clientUserAgent: userAgent,
              fbp: effectiveFbp,
              fbc: effectiveFbc,
              fbclid: input.fbclid,
              externalId: input.visitor_id,
              email,
              phone,
              customData,
            }),
        sendGa4Event({
          offer: offer as Offer,
          eventName: input.event_name,
          clientId: input.ga_client_id || input.visitor_id,
          params: customData,
        }),
      ]);

      if (eventRowId) {
        await supabase
          .from("events")
          .update({
            meta_status: metaResult.status,
            meta_response: metaResult.response,
            meta_request: metaResult.request,
            ga4_status: ga4Result.status,
          })
          .eq("id", eventRowId);
      }
    });

    return NextResponse.json({ ok: true }, { headers });
  } catch (error) {
    console.error("[api/track] erro inesperado", error);
    return NextResponse.json({ ok: false, error: "internal_error" }, { status: 500 });
  }
}
