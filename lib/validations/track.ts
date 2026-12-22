import { z } from "zod";

// content_ids/contents no formato da Meta (ViewContent/Purchase):
// ids sempre string no payload CAPI, mesmo se a página mandar número.
const contentItemSchema = z
  .object({
    id: z.union([z.string(), z.number()]).transform(String),
    quantity: z.number().positive().optional(),
    item_price: z.number().nonnegative().optional(),
  })
  .passthrough();

export const trackEventSchema = z.object({
  offer_slug: z.string().min(1),
  visitor_id: z.string().uuid(),
  event_name: z.string().min(1).max(100),
  // event_id compartilhado com o pixel do navegador pra deduplicação
  // (ex.: ViewContent disparado via fbq com { eventID } e o mesmo id
  // aqui pro CAPI). NÃO exigir UUID: a página pode gerar ids como
  // "vc-<uuid>" — rejeitar derrubava o evento servidor e a Meta
  // contava só o browser (ou duplicava sem dedup). Aceita qualquer
  // string segura e repassa verbatim pra Meta.
  event_id: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "event_id com caracteres inválidos"),
  page_url: z.string().nullable().optional(),
  referrer: z.string().nullable().optional(),
  landing_page: z.string().nullable().optional(),
  is_new_visitor: z.boolean().optional(),
  device_type: z.string().nullable().optional(),
  utm_source: z.string().nullable().optional(),
  utm_medium: z.string().nullable().optional(),
  utm_campaign: z.string().nullable().optional(),
  utm_content: z.string().nullable().optional(),
  utm_term: z.string().nullable().optional(),
  fbclid: z.string().max(512).nullable().optional(),
  fbp: z.string().max(512).nullable().optional(),
  fbc: z.string().max(512).nullable().optional(),
  ga_client_id: z.string().nullable().optional(),
  custom_data: z
    .object({
      value: z.number().optional(),
      currency: z.string().optional(),
      email: z.string().email().optional(),
      phone: z.string().optional(),
      content_name: z.string().optional(),
      content_category: z.string().optional(),
      content_type: z.string().optional(),
      content_ids: z
        .array(z.union([z.string(), z.number()]).transform(String))
        .max(100)
        .optional(),
      contents: z.array(contentItemSchema).max(100).optional(),
      num_items: z.number().int().positive().optional(),
      order_id: z.string().optional(),
      link_url: z.string().optional(),
      duration_seconds: z.number().optional(),
    })
    .passthrough()
    .optional(),
});

export type TrackEventInput = z.infer<typeof trackEventSchema>;
