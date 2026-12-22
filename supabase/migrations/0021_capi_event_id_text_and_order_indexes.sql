-- CAPI: event_id compartilhado com o pixel nem sempre é UUID
-- (a página pode gerar "vc-<uuid>" pro ViewContent). Com a coluna
-- uuid, o /api/track aceita e envia pra Meta, mas a linha do evento
-- não grava. Texto guarda qualquer event_id válido e mantém a dedup
-- interna por (offer_id, event_name, event_id).
-- O código funciona antes desta migration; ela só completa o registro.
alter table events alter column event_id type text using event_id::text;

create index if not exists events_offer_event_id_idx
  on events (offer_id, event_name, event_id);

-- Agregação do Purchase por pedido: busca de itens aprovados da
-- oferta em volta da aprovação + vínculo bump -> principal no payload.
create index if not exists sales_offer_status_approved_idx
  on sales (offer_id, status, approved_at desc);

create index if not exists sales_parent_transaction_idx
  on sales ((raw_payload -> 'purchase' -> 'order_bump' ->> 'parent_purchase_transaction'));
