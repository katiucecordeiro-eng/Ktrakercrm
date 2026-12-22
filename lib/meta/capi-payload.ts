import { sha256, normalizePhone } from "../crypto/hash";

// Eventos internos de engajamento do track.js: ficam no banco (e no
// GA4), mas NUNCA vão pra Meta — Scroll50/Scroll90/PageDuration não
// são eventos de conversão, só poluem o Gerenciador de Eventos e
// podem contaminar otimização/atribuição. O bloqueio fica aqui, no
// builder usado por todo envio CAPI, pra nenhum caminho (track,
// webhook, teste) conseguir mandar esses nomes pra Meta.
export const META_INTERNAL_ONLY_EVENTS = new Set([
  "Scroll50",
  "Scroll90",
  "PageDuration",
]);

export function isMetaInternalOnlyEvent(eventName: string): boolean {
  // Qualquer marca de scroll (Scroll50/Scroll90/...) é interna.
  return META_INTERNAL_ONLY_EVENTS.has(eventName) || /^Scroll\d+$/.test(eventName);
}

export type MetaEventParams = {
  eventName: string;
  /** Mesmo event_id do pixel do navegador (dedup) — repassado verbatim. */
  eventId: string;
  eventTime: number;
  eventSourceUrl?: string | null;
  clientIpAddress?: string | null;
  clientUserAgent?: string | null;
  fbp?: string | null;
  fbc?: string | null;
  /** Sem _fbc, o fbc é montado no formato da Meta a partir do fbclid. */
  fbclid?: string | null;
  externalId: string;
  email?: string | null;
  phone?: string | null;
  // Advanced Matching extra — melhora o Event Match Quality (EMQ) além de
  // email/telefone/external_id. Nem sempre disponíveis (depende do payload
  // de origem); só entram no user_data quando vierem preenchidos.
  firstName?: string | null;
  lastName?: string | null;
  city?: string | null;
  state?: string | null;
  zipCode?: string | null;
  countryCode?: string | null;
  customData?: Record<string, unknown>;
};

// Normalização da Meta pra city/zip: minúsculo, sem espaços (fn/ln/st/
// country já ficam bons só com o trim+lowercase que sha256() já faz).
function hashNoSpaces(value: string): string {
  return sha256(value.replace(/\s+/g, ""));
}

/** Monta o `fbc` no formato da Meta (`fb.1.<ms>.<fbclid>`) quando o
 * cookie _fbc não chegou mas o fbclid da URL foi capturado. */
export function buildFbc(
  fbc: string | null | undefined,
  fbclid: string | null | undefined,
  eventTimeSeconds: number,
): string | null {
  if (fbc?.trim()) return fbc.trim();
  if (fbclid?.trim()) return `fb.1.${eventTimeSeconds * 1000}.${fbclid.trim()}`;
  return null;
}

/**
 * Monta o objeto de evento da Conversions API (sem token — o token vai
 * só na URL da chamada). Função pura, testável sem rede/banco.
 * Retorna null para evento interno (Scroll50/Scroll90/PageDuration),
 * que não deve ser enviado à Meta em nenhum caminho.
 */
export function buildMetaEvent(params: MetaEventParams) {
  if (isMetaInternalOnlyEvent(params.eventName)) return null;

  const userData: Record<string, unknown> = {
    external_id: sha256(params.externalId),
  };
  if (params.clientIpAddress) userData.client_ip_address = params.clientIpAddress;
  if (params.clientUserAgent) userData.client_user_agent = params.clientUserAgent;
  if (params.fbp) userData.fbp = params.fbp;
  const fbc = buildFbc(params.fbc, params.fbclid, params.eventTime);
  if (fbc) userData.fbc = fbc;
  if (params.email) userData.em = sha256(params.email);
  if (params.phone) {
    // DDI 55 garantido pra número BR antes do hash (normalizePhone);
    // telefone incompleto (sem DDD) é omitido em vez de hasheado errado.
    const normalized = normalizePhone(params.phone, params.countryCode);
    if (normalized) userData.ph = sha256(normalized);
  }
  if (params.firstName) userData.fn = sha256(params.firstName);
  if (params.lastName) userData.ln = sha256(params.lastName);
  if (params.city) userData.ct = hashNoSpaces(params.city);
  if (params.state) userData.st = sha256(params.state);
  if (params.zipCode) userData.zp = hashNoSpaces(params.zipCode);
  if (params.countryCode) userData.country = sha256(params.countryCode);

  const customData = params.customData
    ? Object.fromEntries(
        Object.entries(params.customData).filter(
          ([, value]) => value !== undefined && value !== null,
        ),
      )
    : undefined;

  return {
    event_name: params.eventName,
    event_id: params.eventId,
    event_time: params.eventTime,
    event_source_url: params.eventSourceUrl || undefined,
    action_source: "website",
    user_data: userData,
    custom_data: customData,
  };
}
