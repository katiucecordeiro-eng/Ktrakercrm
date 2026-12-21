import { NextResponse, after } from "next/server";
import { timingSafeEqual } from "node:crypto";

import { createAdminClient } from "@/lib/supabase/admin";
import { hotmartWebhookSchema } from "@/lib/validations/hotmart";
import { sha256 } from "@/lib/crypto/hash";
import { sendMetaEvent } from "@/lib/meta/capi";
import { sendGa4Event } from "@/lib/ga4/measurement-protocol";
import { resolveVisitor } from "@/lib/hotmart/resolve-visitor";
import {
  extractSck,
  extractSrc,
  extractTransactionId,
  extractProductId,
  extractBuyer,
  extractCartAbandonmentLead,
  extractPurchaseValue,
  extractPayment,
  extractIdFromUtm,
  extractOrderDate,
  extractApprovedDate,
  extractNetValue,
  PURCHASE_EVENT_STATUS,
} from "@/lib/hotmart/extract";
import { convertToBRL, needsConversion } from "@/lib/utils/currency-convert";
import { resolveHotmartProductName } from "@/lib/hotmart/product-names";
import type { Offer } from "@/lib/types/offer";

export const runtime = "nodejs";

type Json = Record<string, unknown>;
type SupabaseAdmin = ReturnType<typeof createAdminClient>;

// Some só o suficiente pra comparar duas strings sem nunca expor o valor
// completo em log algum — tamanho + começo/fim ajudam a apontar
// exatamente o tipo de divergência (token totalmente diferente vs. só
// truncado/com um caractere a mais) sem virar um vazamento de segredo.
function tokenFingerprint(value: string | null | undefined): string {
  if (!value) return "vazio";
  if (value.length <= 8) return `len=${value.length}`;
  return `len=${value.length} começa="${value.slice(0, 4)}" termina="${value.slice(-4)}"`;
}

// O header exato que a Hotmart usa pro hottok não é 100% garantido entre
// versões da API (v1/v2) — procura qualquer header cujo nome contenha
// "hottok" em vez de exigir o nome exato "hottok", e nunca loga o valor
// de nenhum outro header, só os nomes (não são segredo).
function findHottokHeader(request: Request): string | null {
  for (const [key, value] of request.headers.entries()) {
    if (key.toLowerCase().includes("hottok")) return value;
  }
  return null;
}

async function logWebhook(
  supabase: SupabaseAdmin | null,
  payload: unknown,
  status: string,
  error?: string,
) {
  if (!supabase) return;
  try {
    await supabase.from("webhook_logs").insert({
      source: "hotmart",
      payload: payload ?? null,
      status,
      error: error ?? null,
    });
  } catch (logError) {
    // O log é auditoria, não pode derrubar o webhook se o banco estiver
    // fora do ar.
    console.error("[api/webhooks/hotmart] falha ao gravar webhook_logs", logError);
  }
}

async function resolveOffer(supabase: SupabaseAdmin, productId: string): Promise<Offer | null> {
  const { data } = await supabase
    .from("offers")
    .select("*")
    .contains("hotmart_product_ids", [productId])
    .maybeSingle();
  return (data as Offer | null) ?? null;
}

async function handlePurchaseEvent(
  supabase: SupabaseAdmin,
  data: Json,
  status: string,
): Promise<string> {
  const productId = extractProductId(data);
  if (!productId) return "no_product_id";

  const offer = await resolveOffer(supabase, productId);
  if (!offer) return "no_offer_match";

  const transactionId = extractTransactionId(data);
  if (!transactionId) return "no_transaction_id";

  const buyer = extractBuyer(data);
  const sck = extractSck(data);
  const src = extractSrc(data);
  const visitor = await resolveVisitor(supabase, sck, buyer.email);

  const utmCampaign = visitor?.utm_campaign ?? null;
  const utmMedium = visitor?.utm_medium ?? null;
  const utmContent = visitor?.utm_content ?? null;

  const { data: existingSale } = await supabase
    .from("sales")
    .select("id, status")
    .eq("hotmart_transaction_id", transactionId)
    .maybeSingle();

  const wasApproved = existingSale?.status === "approved";
  const { value: originalValue, currency: originalCurrency } = extractPurchaseValue(data);
  // O público é majoritariamente brasileiro, mas de vez em quando um
  // comprador estrangeiro paga em outra moeda — sem converter, esse valor
  // entrava bruto no dashboard, somado como se já fosse BRL junto com o
  // resto (inflando/distorcendo todos os agregados). gross_value/currency
  // gravados sempre em BRL; original_value/original_currency guardam o
  // valor bruto original só como referência. Mantém o valor/moeda originais
  // pro Meta CAPI/GA4 abaixo — a Meta já faz sua própria conversão pra
  // moeda da conta ao consolidar ROAS, então enviar o valor "de verdade"
  // da transação é mais correto do que reconverter antes de mandar.
  let grossValue = originalValue;
  let currency = originalCurrency;
  let originalValueForRow: number | null = null;
  let originalCurrencyForRow: string | null = null;
  // Comissão líquida (o que a usuária de fato recebe, sem a taxa da
  // Hotmart) — mesma taxa de câmbio da conversão do valor bruto acima,
  // já que a Hotmart faz o split de comissão na moeda da própria venda.
  let netValue = extractNetValue(data);
  if (originalValue !== null && needsConversion(originalCurrency)) {
    const converted = await convertToBRL(originalValue, originalCurrency);
    if (converted) {
      grossValue = converted.valueBRL;
      currency = "BRL";
      originalValueForRow = originalValue;
      originalCurrencyForRow = originalCurrency;
      if (netValue !== null) netValue *= converted.rate;
    } else {
      console.error("[api/webhooks/hotmart] falha ao converter valor pra BRL, gravando valor original", {
        transactionId,
        originalValue,
        originalCurrency,
      });
    }
  }
  const payment = extractPayment(data);
  const now = new Date().toISOString();
  // Datas reais da compra (não a hora em que o webhook foi processado) —
  // sem isso, um reenvio da Hotmart (reprocessamento manual, ou uma
  // entrega atrasada) grava a venda como se tivesse acontecido agora,
  // igual ao bug já corrigido no backfill retroativo (ver extractOrderDate).
  const orderDate = extractOrderDate(data);
  const approvedDate = extractApprovedDate(data);
  const product = data.product as Json | undefined;

  const saleRow: Record<string, unknown> = {
    offer_id: offer.id,
    visitor_id: visitor?.id ?? null,
    hotmart_transaction_id: transactionId,
    product_id: productId,
    product_name: resolveHotmartProductName(productId, product?.name as string | undefined),
    status,
    payment_method: payment.method,
    installments: payment.installments,
    gross_value: grossValue,
    // Comissão líquida da usuária (data.commissions, source PRODUCER) —
    // null quando o payload ainda não trouxe o split (ex. venda pendente).
    net_value: netValue,
    currency,
    original_value: originalValueForRow,
    original_currency: originalCurrencyForRow,
    buyer_email_hash: buyer.email ? sha256(buyer.email) : null,
    buyer_name: buyer.name,
    utm_source: visitor?.utm_source ?? src ?? null,
    utm_medium: utmMedium,
    utm_campaign: utmCampaign,
    utm_content: utmContent,
    utm_term: visitor?.utm_term ?? null,
    campaign_id: extractIdFromUtm(utmCampaign),
    adset_id: extractIdFromUtm(utmMedium),
    ad_id: extractIdFromUtm(utmContent),
    raw_payload: data,
  };

  // created_at só é setado explicitamente na primeira gravação dessa
  // transação — um upsert de atualização de status (ex. aprovado →
  // reembolsado) não deve mexer em quando a compra foi de fato iniciada.
  if (!existingSale && orderDate) saleRow.created_at = orderDate;
  if (status === "approved") saleRow.approved_at = approvedDate ?? now;
  if (status === "refunded" || status === "chargeback") saleRow.refunded_at = now;

  await supabase.from("sales").upsert(saleRow, { onConflict: "hotmart_transaction_id" });

  // offer.active=false ("Pausar" em Configurações → Ofertas) nunca deixa
  // de gravar a venda em si — só corta o sinal de saída pra Meta/GA4,
  // que é o que a usuária quer poder desligar rápido pra isolar se o
  // tracking tem algo a ver com um problema de vendas, sem perder dado.
  if (status === "approved" && !wasApproved && offer.active) {
    after(async () => {
      const eventId = `hotmart-${transactionId}`;
      // Usa a data real de aprovação (não o momento do processamento) —
      // importante quando este webhook é um reenvio/reprocessamento da
      // Hotmart de uma venda que já aconteceu há horas: sem isso, a Meta
      // recebe o Purchase como se a conversão fosse agora, distorcendo a
      // atribuição por horário/dia. A CAPI aceita event_time de até 7 dias
      // atrás; se vier mais antigo que isso (payload sem approved_date
      // utilizável), cai no comportamento anterior (agora).
      const eventTime = approvedDate
        ? Math.floor(new Date(approvedDate).getTime() / 1000)
        : Math.floor(Date.now() / 1000);

      const [metaResult, ga4Result] = await Promise.all([
        sendMetaEvent({
          offer,
          eventName: "Purchase",
          eventId,
          eventTime,
          // IP/user-agent/landing guardados no visitante na primeira
          // visita — sem eles o Purchase servidor perde qualidade de
          // match (EMQ) mesmo com fbc/fbp/email presentes.
          eventSourceUrl: visitor?.landing_page ?? null,
          clientIpAddress: visitor?.ip ?? null,
          clientUserAgent: visitor?.user_agent ?? null,
          fbp: visitor?.fbp ?? null,
          fbc: visitor?.fbc ?? null,
          externalId: visitor?.id ?? transactionId,
          email: buyer.email,
          phone: buyer.phone,
          firstName: buyer.firstName,
          lastName: buyer.lastName,
          city: buyer.city,
          state: buyer.state,
          zipCode: buyer.zipCode,
          countryCode: buyer.countryCode,
          // Valor/moeda originais da transação (não o convertido pra BRL)
          // — a Meta já faz sua própria conversão pra moeda da conta ao
          // consolidar ROAS.
          customData: { value: originalValue, currency: originalCurrency },
        }),
        sendGa4Event({
          offer,
          eventName: "Purchase",
          clientId: visitor?.ga_client_id || visitor?.id || transactionId,
          params: { value: originalValue, currency: originalCurrency, transaction_id: transactionId },
        }),
      ]);

      if (metaResult.status === "failed" || ga4Result.status === "failed") {
        console.error("[api/webhooks/hotmart] falha ao notificar Meta/GA4", {
          transactionId,
          metaResult,
          ga4Result,
        });
      }
    });
  }

  return "processed";
}

async function handleCartAbandonment(supabase: SupabaseAdmin, data: Json): Promise<string> {
  const productId = extractProductId(data);
  if (!productId) return "no_product_id";

  const offer = await resolveOffer(supabase, productId);
  if (!offer) return "no_offer_match";

  const lead = extractCartAbandonmentLead(data);
  const sck = extractSck(data);
  const visitor = sck
    ? (await supabase.from("visitors").select("id").eq("id", sck).maybeSingle()).data
    : null;

  await supabase.from("leads").insert({
    offer_id: offer.id,
    visitor_id: visitor?.id ?? null,
    name: lead.name,
    email: lead.email,
    phone: lead.phone,
    source: "hotmart_cart_abandonment",
  });

  return "processed";
}

export async function POST(request: Request) {
  let supabase: SupabaseAdmin | null;
  try {
    supabase = createAdminClient();
  } catch (error) {
    console.error("[api/webhooks/hotmart] Supabase não configurado", error);
    supabase = null;
  }

  let rawBody: unknown = null;

  try {
    rawBody = await request.json();
  } catch {
    await logWebhook(supabase, null, "invalid_json");
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const parsed = hotmartWebhookSchema.safeParse(rawBody);
  if (!parsed.success) {
    await logWebhook(supabase, rawBody, "invalid_payload", parsed.error.message);
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const payload = parsed.data;
  const receivedToken = (findHottokHeader(request) || payload.hottok || "").trim();
  const expectedToken = process.env.HOTMART_HOTTOK?.trim();

  // .trim() nos dois lados — um espaço em branco colado sem querer no
  // valor da env var na Vercel (ou no header/body vindo da Hotmart) faz
  // essa comparação falhar de um jeito invisível, sem nenhuma pista de
  // que os valores "parecem" iguais.
  // Comparação em tempo constante quando os tamanhos batem — evita
  // vazar o token por timing. Sem HOTMART_HOTTOK configurada o webhook
  // segue aceitando (compatibilidade), mas isso deve ser tratado como
  // pendência de segurança: em produção ela está configurada.
  const tokenMatches =
    expectedToken !== undefined &&
    receivedToken.length === expectedToken.length &&
    timingSafeEqual(Buffer.from(receivedToken), Buffer.from(expectedToken));
  if (expectedToken && !tokenMatches) {
    const headerNames = Array.from(request.headers.keys()).join(", ");
    await logWebhook(
      supabase,
      payload,
      "invalid_hottok",
      `recebido: ${tokenFingerprint(receivedToken)} | esperado (HOTMART_HOTTOK): ${tokenFingerprint(expectedToken)} | headers: ${headerNames}`,
    );
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  if (!supabase) {
    return NextResponse.json({ ok: false, error: "supabase_not_configured" }, { status: 200 });
  }

  try {
    const data = payload.data as Json;
    let resultStatus: string;

    if (payload.event === "PURCHASE_OUT_OF_SHOPPING_CART") {
      resultStatus = await handleCartAbandonment(supabase, data);
    } else {
      const status = PURCHASE_EVENT_STATUS[payload.event];
      if (status) {
        resultStatus = await handlePurchaseEvent(supabase, data, status);
      } else {
        await logWebhook(supabase, payload, "ignored_event");
        return NextResponse.json({ ok: true });
      }
    }

    // "processed" é sucesso de verdade; qualquer outro valor (no_product_id,
    // no_offer_match, no_transaction_id) indica que o webhook chegou mas
    // nada foi gravado — antes isso era logado como "processed" mesmo
    // assim, mascarando vendas reais que caíam sem oferta correspondente
    // (ex.: product.id não bate com nenhum offers.hotmart_product_ids).
    await logWebhook(supabase, payload, resultStatus);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[api/webhooks/hotmart] erro inesperado", error);
    await logWebhook(
      supabase,
      payload,
      "error",
      error instanceof Error ? error.message : String(error),
    );
    // 200 mesmo em erro interno: evita que a Hotmart fique reentregando o
    // mesmo webhook indefinidamente enquanto o payload já está logado.
    return NextResponse.json({ ok: false }, { status: 200 });
  }
}
