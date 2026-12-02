-- Margem por ANÚNCIO de um SKU (Dashboard do SKU).
--
-- O dono pediu (02/12) a margem de cada anúncio ao lado do preço, e não só a
-- da conta. `get_sku_margins` (D-720, 5X) soma por conta, loja, marketplace e
-- consolidado; esta função devolve os MESMOS somatórios abertos por anúncio:
--
--   Mercado Livre: conta + MLB do item vendido (`order_items.item_id`, pela
--     `ml_sales_lines.line_id`). A regra de pedido coberto e de custo é a de
--     `get_sku_margins` (5F): frete observado, comissão e custo conhecidos e
--     uma linha de item; custo na data da venda, kit pelos componentes. As
--     CTEs foram copiadas sem mudança — o teste de integração confere que a
--     soma dos anúncios de uma conta é a margem da conta.
--   Shopee: loja + `item_id` do anúncio, pela classificação de
--     `get_shopee_faturamento_pedidos` (5U). Um pedido com o SKU em mais de um
--     anúncio não é atribuído a nenhum (anuncio nulo): o recebido não é
--     rateado entre itens, a mesma régua que não atribui pedido de vários SKUs.
--
-- Uma linha por (marketplace, conta, anúncio) com venda válida no período.
-- Anúncio sem venda não tem linha: ausência de dado não vira margem zero.
-- `security invoker`: a RLS de quem chama recorta contas e lojas.
--
-- A razão (margem) NÃO sai daqui: a tela aplica `evaluateSkuMargin`
-- (`@sb/domain`), a mesma de `get_sku_margins`.

create or replace function public.get_sku_listing_margins(
  p_organization_id uuid,
  p_sku_id uuid,
  p_date_from date,
  p_date_to date
)
returns table (
  marketplace text,
  conta_id uuid,
  anuncio text,
  unidades bigint,
  pedidos bigint,
  receita numeric,
  pedidos_cobertos bigint,
  receita_coberta numeric,
  recebido_coberto numeric,
  custo_coberto numeric,
  pedidos_custo_atual bigint
)
language plpgsql
stable
security invoker
set search_path = ''
set plan_cache_mode = 'force_custom_plan'
set work_mem = '32MB'
as $$
begin
  if p_date_from is null or p_date_to is null or p_date_to < p_date_from then
    raise exception 'periodo invalido';
  end if;

  if p_date_to - p_date_from > 366 then
    raise exception 'periodo maximo de 366 dias';
  end if;

  return query
  with
  alvo as materialized (
    select s.id as sku_id
    from public.skus s
    where s.organization_id = p_organization_id
      and s.id = p_sku_id
  ),
  -- ======================= Mercado Livre (5F, D-356) =======================
  pedidos_alvo as materialized (
    select distinct l.order_id
    from public.ml_sales_lines l
    where l.sku_id in (select a.sku_id from alvo a)
      and l.organization_id = p_organization_id
      and l.date_created >= (p_date_from::timestamp at time zone 'America/Sao_Paulo')
      and l.date_created < ((p_date_to + 1)::timestamp at time zone 'America/Sao_Paulo')
  ),
  linhas as materialized (
    select
      l.order_id,
      l.ml_account_id,
      l.date_created,
      l.line_id as item_id,
      oi.item_id as anuncio,
      l.sku_id,
      l.quantity,
      l.quantity * l.unit_price as receita,
      l.sale_fee * l.quantity as comissao,
      l.shipping_share as frete
    from public.ml_sales_lines l
    left join public.order_items oi on oi.id = l.line_id
    where l.order_id in (select p.order_id from pedidos_alvo p)
      and l.organization_id = p_organization_id
  ),
  skus_janela as materialized (
    select distinct l.sku_id from linhas l where l.sku_id is not null
  ),
  componentes as materialized (
    select sc.kit_sku_id, sc.component_sku_id, sc.quantity
    from public.sku_components sc
    where sc.kit_sku_id in (select j.sku_id from skus_janela j)
  ),
  historico as materialized (
    select t.sku_id, t.desde, t.ate, t.new_cost
    from (
      select
        h.sku_id,
        h.changed_at as desde,
        lead(h.changed_at) over (partition by h.sku_id order by h.changed_at, h.id) as ate,
        h.new_cost
      from public.sku_cost_history h
      where h.sku_id in (
        select j.sku_id from skus_janela j
        union
        select c.component_sku_id from componentes c
      )
    ) t
    where t.desde < ((p_date_to + 1)::timestamp at time zone 'America/Sao_Paulo')
      and (t.ate is null or t.ate > (p_date_from::timestamp at time zone 'America/Sao_Paulo'))
  ),
  custo_kit as materialized (
    select
      l.item_id,
      count(*) as componentes,
      case when count(*) > 0 and bool_and(v.custo_unitario is not null)
           then sum(v.custo_unitario * c.quantity) end as custo,
      case when bool_and(v.fonte = 'historico') then 'historico' else 'atual' end as fonte
    from linhas l
    join componentes c on c.kit_sku_id = l.sku_id
    join public.skus cs on cs.id = c.component_sku_id
    left join historico hc
      on hc.sku_id = cs.id
     and hc.desde <= l.date_created
     and (hc.ate is null or l.date_created < hc.ate)
    cross join lateral (
      select
        nullif(coalesce(hc.new_cost, cs.purchase_cost), 0) as custo_unitario,
        case
          when coalesce(hc.new_cost, 0) > 0 then 'historico'
          when coalesce(cs.purchase_cost, 0) > 0 then 'atual'
        end as fonte
    ) v
    group by l.item_id
  ),
  custo as (
    select
      l.item_id,
      case
        when s.kind = 'KIT' and k.componentes > 0 then k.custo
        else nullif(coalesce(hs.new_cost, s.purchase_cost), 0)
      end * l.quantity as custo,
      case
        when s.kind = 'KIT' and k.componentes > 0 then k.fonte
        when coalesce(hs.new_cost, 0) > 0 then 'historico'
        when coalesce(s.purchase_cost, 0) > 0 then 'atual'
      end as fonte
    from linhas l
    join public.skus s on s.id = l.sku_id
    left join historico hs
      on hs.sku_id = s.id
     and hs.desde <= l.date_created
     and (hs.ate is null or l.date_created < hs.ate)
    left join custo_kit k on k.item_id = l.item_id
  ),
  ml_pedido as materialized (
    select
      l.order_id,
      count(*) as itens,
      bool_and(l.comissao is not null) as comissao_ok,
      bool_and(c.custo is not null) as custo_ok,
      bool_or(c.fonte = 'atual') as custo_atual,
      max(l.frete) as frete
    from linhas l
    left join custo c on c.item_id = l.item_id
    group by l.order_id
  ),
  ml_linha as (
    select
      l.ml_account_id,
      l.anuncio,
      l.order_id,
      l.quantity,
      l.receita,
      l.comissao,
      p.frete,
      c.custo,
      p.custo_atual,
      (p.frete is not null and p.comissao_ok and p.custo_ok and p.itens = 1) as coberto
    from linhas l
    join ml_pedido p on p.order_id = l.order_id
    left join custo c on c.item_id = l.item_id
    where l.sku_id in (select a.sku_id from alvo a)
  ),
  ml_anuncio as (
    select
      'MERCADO_LIVRE'::text as marketplace,
      m.ml_account_id as conta_id,
      m.anuncio,
      sum(m.quantity)::bigint as unidades,
      count(distinct m.order_id)::bigint as pedidos,
      sum(m.receita) as receita,
      count(*) filter (where m.coberto)::bigint as pedidos_cobertos,
      sum(m.receita) filter (where m.coberto) as receita_coberta,
      sum(m.receita - m.comissao - m.frete) filter (where m.coberto) as recebido_coberto,
      sum(m.custo) filter (where m.coberto) as custo_coberto,
      count(*) filter (where m.coberto and m.custo_atual)::bigint as pedidos_custo_atual
    from ml_linha m
    group by m.ml_account_id, m.anuncio
  ),
  -- ========================= Shopee (5U, D-437) ============================
  shopee as materialized (
    select k.*
    from public.get_shopee_faturamento_pedidos(p_organization_id, p_date_from, p_date_to, null) k
    where k.environment = 'live'
      and k.loja_lida
      and k.sku_unico in (select a.sku_id from alvo a)
  ),
  -- O anúncio do pedido: só quando o SKU saiu de UM anúncio no pedido.
  shopee_item as (
    select
      i.shopee_shop_id,
      i.order_sn,
      case when count(distinct i.item_id) = 1 then min(i.item_id)::text end as anuncio
    from public.shopee_order_items i
    where (i.shopee_shop_id, i.order_sn) in (select p.shopee_shop_id, p.order_sn from shopee p)
    group by i.shopee_shop_id, i.order_sn
  ),
  shopee_anuncio as (
    select
      'SHOPEE'::text as marketplace,
      p.shopee_shop_id as conta_id,
      si.anuncio,
      sum(p.unidades)::bigint as unidades,
      count(*)::bigint as pedidos,
      coalesce(sum(p.receita), 0) as receita,
      count(*) filter (where p.coberto)::bigint as pedidos_cobertos,
      sum(p.receita) filter (where p.coberto) as receita_coberta,
      sum(p.recebido + coalesce(p.ajustes, 0)) filter (where p.coberto) as recebido_coberto,
      sum(p.custo) filter (where p.coberto) as custo_coberto,
      count(*) filter (where p.coberto and p.custo_atual)::bigint as pedidos_custo_atual
    from shopee p
    left join shopee_item si on si.shopee_shop_id = p.shopee_shop_id and si.order_sn = p.order_sn
    group by p.shopee_shop_id, si.anuncio
  )
  select
    x.marketplace, x.conta_id, x.anuncio, x.unidades, x.pedidos,
    round(x.receita, 2), x.pedidos_cobertos,
    round(x.receita_coberta, 2), round(x.recebido_coberto, 2), round(x.custo_coberto, 2),
    x.pedidos_custo_atual
  from (
    select * from ml_anuncio
    union all
    select * from shopee_anuncio
  ) x
  order by x.marketplace, x.conta_id, x.receita desc, x.anuncio;
end;
$$;

comment on function public.get_sku_listing_margins(uuid, uuid, date, date) is
  'Margem por anúncio de um SKU: os somatórios de get_sku_margins (5X) abertos por marketplace, conta/loja e anúncio (MLB do item vendido no ML; item_id na Shopee, nulo quando o pedido tem o SKU em mais de um anúncio), até 366 dias. Mesma regra de pedido coberto e de custo na data da venda; a soma dos anúncios de uma conta é a margem da conta. Anúncio sem venda não tem linha. security invoker: só as contas e lojas que a RLS de quem chama alcança.';

revoke all on function public.get_sku_listing_margins(uuid, uuid, date, date) from public, anon;
grant execute on function public.get_sku_listing_margins(uuid, uuid, date, date) to authenticated, service_role;
