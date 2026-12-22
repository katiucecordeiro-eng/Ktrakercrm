import { decryptSecret } from "@/lib/crypto/secrets";
import { postWithRetry, type SendResult } from "@/lib/utils/fetch-retry";
import type { Offer } from "@/lib/types/offer";
import { buildMetaEvent, type MetaEventParams } from "./capi-payload";

export { META_INTERNAL_ONLY_EVENTS, isMetaInternalOnlyEvent } from "./capi-payload";

const META_API_VERSION = "v21.0";

export function metaTestEventCodeEnvName(slug: string) {
  return `META_TEST_EVENT_CODE_${slug.toUpperCase().replace(/-/g, "_")}`;
}

type SendMetaEventParams = MetaEventParams & { offer: Offer };

export async function sendMetaEvent(
  params: SendMetaEventParams,
): Promise<(SendResult | { status: "skipped"; response: unknown }) & { request: unknown }> {
  const { offer, ...eventParams } = params;

  // Scroll50/Scroll90/PageDuration são métrica interna: nunca vão pra
  // Meta, mesmo que algum caminho tente enviar (buildMetaEvent barra).
  const eventData = buildMetaEvent(eventParams);
  if (!eventData) {
    return {
      status: "skipped",
      response: { reason: `Evento interno ${params.eventName} não é enviado à Meta` },
      request: null,
    };
  }

  // Mesmo sem pixel/token, devolve o payload montado como `request`
  // pra auditoria (events.meta_request mostra o que SERIA enviado).
  if (!offer.meta_pixel_id) {
    return { status: "skipped", response: { reason: "Oferta sem Pixel ID configurado" }, request: eventData };
  }

  const token = decryptSecret(offer.meta_capi_token);
  if (!token) {
    return {
      status: "skipped",
      response: { reason: "Token CAPI não configurado para esta oferta" },
      request: eventData,
    };
  }

  const body: Record<string, unknown> = {
    data: [eventData],
  };

  // Campo do formulário da oferta é a fonte principal (não exige redeploy
  // pra cadastrar uma oferta nova); env var por slug fica só como fallback
  // legado pra quem configurou antes desse campo existir.
  const testEventCode = offer.meta_test_event_code || process.env[metaTestEventCodeEnvName(offer.slug)];
  if (testEventCode) {
    body.test_event_code = testEventCode;
  }

  const url = `https://graph.facebook.com/${META_API_VERSION}/${offer.meta_pixel_id}/events?access_token=${encodeURIComponent(token)}`;

  // Guarda só o evento em si (user_data já vem hasheado) — nunca o
  // access_token, que fica só na URL da chamada.
  const result = await postWithRetry(url, body);
  return { ...result, request: eventData };
}
