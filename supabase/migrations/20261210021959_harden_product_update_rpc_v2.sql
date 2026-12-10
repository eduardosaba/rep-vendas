-- CANDIDATA PARA STAGING - NAO APLICAR EM PRODUCAO SEM HOMOLOGACAO.
-- Perfil temporario: somente Master, escopo GLOBAL/PLATFORM_GLOBAL, marca especifica.
-- Requer patch TypeScript correspondente. Nao altera migrations antigas.
BEGIN;

-- Identifica novos registros protegidos; historico anterior continua intacto.
ALTER TABLE public.product_update_jobs ADD COLUMN IF NOT EXISTS security_version smallint NOT NULL DEFAULT 1;
ALTER TABLE public.product_update_jobs ADD COLUMN IF NOT EXISTS next_row_index integer NOT NULL DEFAULT 0;
ALTER TABLE public.product_update_jobs ADD COLUMN IF NOT EXISTS expected_rows integer;
ALTER TABLE public.product_update_jobs ADD COLUMN IF NOT EXISTS active_chunk_end integer;
ALTER TABLE public.product_update_job_items ADD COLUMN IF NOT EXISTS security_version smallint NOT NULL DEFAULT 1;
ALTER TABLE public.product_update_job_items ADD COLUMN IF NOT EXISTS organization_id uuid;
ALTER TABLE public.product_update_job_items ADD COLUMN IF NOT EXISTS brand_snapshot text;
ALTER TABLE public.product_update_job_items ADD COLUMN IF NOT EXISTS operation_key text;
CREATE UNIQUE INDEX IF NOT EXISTS idx_product_update_items_operation_key ON public.product_update_job_items(operation_key);
ALTER TABLE public.product_update_jobs ALTER COLUMN security_version SET DEFAULT 2;
ALTER TABLE public.product_update_job_items ALTER COLUMN security_version SET DEFAULT 2;

ALTER TABLE public.product_update_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_update_job_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.product_update_jobs, public.product_update_job_items FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.product_update_jobs, public.product_update_job_items TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.product_update_jobs, public.product_update_job_items TO service_role;
DROP POLICY IF EXISTS "Admins can manage jobs" ON public.product_update_jobs;
DROP POLICY IF EXISTS "Admins can manage job items" ON public.product_update_job_items;
DROP POLICY IF EXISTS "Smart update master read jobs" ON public.product_update_jobs;
DROP POLICY IF EXISTS "Smart update master read items" ON public.product_update_job_items;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename IN ('product_update_jobs','product_update_job_items')) THEN
    RAISE EXCEPTION 'Politicas RLS adicionais encontradas: revise antes de aplicar';
  END IF;
END $$;
CREATE POLICY "Smart update master read jobs" ON public.product_update_jobs FOR SELECT TO authenticated USING (
  EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.role::text = 'master')
);
CREATE POLICY "Smart update master read items" ON public.product_update_job_items FOR SELECT TO authenticated USING (
  EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.role::text = 'master')
);

-- Whitelist fisica derivada do PRODUCT_SYNC_FIELDS (cost_price -> cost).
-- O campo legado stock nao consta no registro atual; nao e liberado nesta versao.
CREATE OR REPLACE FUNCTION public.product_update_v2_field(p_field text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(p_field = ANY(ARRAY[
    'sku','barcode','name','reference_code','reference_id','is_launch','is_active',
    'is_best_seller','is_destaque','price_on_request','price','sale_price','original_price',
    'cost','stock_quantity','min_stock_level','category','colecao','brand','material',
    'tipo_montagem','color','gender','description','technical_specs'
  ]::text[]), false);
$$;

-- Esta funcao e interna; executada no contexto das RPCs privilegiadas.
CREATE OR REPLACE FUNCTION public.product_update_v2_job(p_job_id uuid, p_rollback boolean)
RETURNS public.product_update_jobs LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.product_update_jobs%ROWTYPE;
  c jsonb;
  k text;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.role::text = 'master'
  ) THEN RAISE EXCEPTION 'Acesso negado: Master autenticado obrigatorio' USING ERRCODE = '42501'; END IF;
  SELECT * INTO j FROM public.product_update_jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Job nao encontrado'; END IF;
  IF j.security_version <> 2 OR j.created_by IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Job legado ou de outro operador: revisao obrigatoria' USING ERRCODE = '42501';
  END IF;
  IF p_rollback THEN
    IF j.status NOT IN ('completed','partially_completed','failed','rollback_processing','partially_rolled_back','rolled_back') THEN
      RAISE EXCEPTION 'Estado invalido para rollback: %', j.status;
    END IF;
  ELSE
    IF j.status NOT IN ('pending','processing') THEN RAISE EXCEPTION 'Estado invalido para atualizacao: %', j.status; END IF;
  END IF;
  c := j.configuration;
  IF coalesce(c #>> '{scope,type}', '') NOT IN ('GLOBAL','PLATFORM_GLOBAL') THEN
    RAISE EXCEPTION 'Escopo indisponivel nesta versao de homologacao' USING ERRCODE = '42501';
  END IF;
  IF coalesce(c #>> '{brandScope,mode}', '') <> 'specific' OR coalesce(btrim(c #>> '{brandScope,selectedBrandName}'), '') = '' THEN
    RAISE EXCEPTION 'Selecione uma marca especifica';
  END IF;
  IF coalesce(c #>> '{userScope,mode}', 'all') NOT IN ('all','specific') THEN RAISE EXCEPTION 'Escopo de usuarios invalido'; END IF;
  IF coalesce(c #>> '{userScope,mode}', 'all') = 'specific' THEN
    IF jsonb_typeof(c #> '{userScope,targetUserIds}') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Lista de usuarios obrigatoria'; END IF;
    IF jsonb_array_length(c #> '{userScope,targetUserIds}') = 0 THEN RAISE EXCEPTION 'Lista de usuarios vazia'; END IF;
  END IF;
  FOREACH k IN ARRAY ARRAY['targetUserIds','targetCompanyIds','targetOrganizationIds'] LOOP
    IF (c->'scope') ? k AND jsonb_typeof(c->'scope'->k) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Lista de escopo invalida: %', k; END IF;
  END LOOP;
  IF jsonb_typeof(c->'actions') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Acoes invalidas'; END IF;
  IF jsonb_array_length(c->'actions') = 0 THEN RAISE EXCEPTION 'Acoes vazias'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(c->'actions') a WHERE
    coalesce(a->>'targetLayer','') <> 'global' OR NOT public.product_update_v2_field(CASE a->>'targetField' WHEN 'cost_price' THEN 'cost' ELSE a->>'targetField' END)
  ) THEN RAISE EXCEPTION 'Campo ou camada nao autorizada'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(c->'actions') a WHERE a->>'targetField' = 'brand') AND jsonb_array_length(c->'actions') <> 1 THEN
    RAISE EXCEPTION 'Alteracao de marca exige job exclusivo nesta versao';
  END IF;
  RETURN j;
END;
$$;

CREATE OR REPLACE FUNCTION public.product_update_v2_target_allowed(
  j public.product_update_jobs, i public.product_update_job_items, p public.products, p_rollback boolean
) RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  c jsonb := j.configuration;
  selected_brand text := upper(btrim(j.configuration #>> '{brandScope,selectedBrandName}'));
  ids jsonb;
  k text;
  actual_id uuid;
BEGIN
  IF i.security_version <> 2 OR i.job_id IS DISTINCT FROM j.id OR i.product_id IS DISTINCT FROM p.id OR i.target_record_id IS DISTINCT FROM p.id
     OR i.operation_key IS DISTINCT FROM (j.id::text || ':' || p.id::text || ':' || i.target_field)
     OR i.target_table IS DISTINCT FROM 'products' OR i.target_layer IS DISTINCT FROM 'global' OR NOT public.product_update_v2_field(i.target_field) THEN RETURN false; END IF;
  IF i.user_id IS DISTINCT FROM p.user_id OR i.company_id IS DISTINCT FROM p.company_id OR i.organization_id IS DISTINCT FROM p.organization_id THEN RETURN false; END IF;
  IF upper(btrim(i.brand_snapshot)) IS DISTINCT FROM selected_brand THEN RETURN false; END IF;
  IF NOT (p_rollback AND i.target_field = 'brand') AND upper(btrim(p.brand)) IS DISTINCT FROM selected_brand THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c->'actions') a WHERE a->>'targetLayer'='global'
       AND (CASE a->>'targetField' WHEN 'cost_price' THEN 'cost' ELSE a->>'targetField' END) = i.target_field
       AND a->>'operation' = i.action_type) THEN RETURN false; END IF;
  IF coalesce(c #>> '{userScope,mode}', 'all') = 'specific' THEN
    IF NOT coalesce((c #> '{userScope,targetUserIds}') ? p.user_id::text, false) THEN RETURN false; END IF;
  END IF;
  FOREACH k IN ARRAY ARRAY['targetUserIds','targetCompanyIds','targetOrganizationIds'] LOOP
    ids := c->'scope'->k;
    IF ids IS NOT NULL AND jsonb_array_length(ids) > 0 THEN
      actual_id := CASE k WHEN 'targetUserIds' THEN p.user_id WHEN 'targetCompanyIds' THEN p.company_id ELSE p.organization_id END;
      IF NOT coalesce(ids ? actual_id::text, false) THEN RETURN false; END IF;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;

-- Usa o tipo fisico da coluna (inclusive NULL), nao um cast recebido do cliente.
CREATE OR REPLACE FUNCTION public.product_update_v2_typed_value(p_field text, p_value jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT public.product_update_v2_field(p_field) THEN RAISE EXCEPTION 'Campo nao autorizado'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.products'::regclass AND attname=p_field AND attnum>0 AND NOT attisdropped AND attgenerated='') THEN
    RAISE EXCEPTION 'Campo fisico indisponivel: %', p_field USING ERRCODE='42703';
  END IF;
  RETURN to_jsonb(jsonb_populate_record(NULL::public.products, jsonb_build_object(p_field, p_value))) -> p_field;
END;
$$;

-- Reserva exclusiva de um intervalo da planilha; nao permite pular linhas.
CREATE OR REPLACE FUNCTION public.begin_product_update_chunk_v2(p_job_id uuid,p_start integer,p_end integer,p_total integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp SET statement_timeout = '60s' SET lock_timeout = '10s' AS $$
DECLARE j public.product_update_jobs%ROWTYPE;
BEGIN
  j := public.product_update_v2_job(p_job_id,false);
  IF p_start IS NULL OR p_end IS NULL OR p_total IS NULL OR p_total<=0 OR p_start<0 OR p_end<=p_start OR p_end>p_total OR p_end-p_start>500 THEN
    RAISE EXCEPTION 'Intervalo da planilha invalido';
  END IF;
  IF j.active_chunk_end IS NOT NULL THEN RAISE EXCEPTION 'Lote anterior em processamento ou interrompido: consulte o historico'; END IF;
  IF p_start<>j.next_row_index OR (j.expected_rows IS NOT NULL AND j.expected_rows<>p_total) THEN RAISE EXCEPTION 'Intervalo fora da sequencia esperada'; END IF;
  UPDATE public.product_update_jobs SET status='processing',started_at=coalesce(started_at,now()),expected_rows=p_total,active_chunk_end=p_end WHERE id=j.id;
  RETURN jsonb_build_object('start',p_start,'end',p_end,'total',p_total);
END;
$$;

-- Protege contra insercoes tardias em job encerrado e contra intervalos concorrentes.
CREATE OR REPLACE FUNCTION public.guard_product_update_v2_item_insert()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE j public.product_update_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.product_update_jobs WHERE id=NEW.job_id FOR UPDATE;
  IF NOT FOUND OR NEW.security_version<>2 OR j.security_version<>2 OR j.status<>'processing'
    OR j.active_chunk_end IS NULL OR NEW.row_number<=j.next_row_index OR NEW.row_number>j.active_chunk_end
    OR NEW.status<>'pending' OR NEW.operation_key IS NULL THEN
    RAISE EXCEPTION 'Item fora de um lote reservado';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS guard_product_update_v2_item_insert ON public.product_update_job_items;
CREATE TRIGGER guard_product_update_v2_item_insert BEFORE INSERT ON public.product_update_job_items
FOR EACH ROW EXECUTE FUNCTION public.guard_product_update_v2_item_insert();

CREATE OR REPLACE FUNCTION public.apply_product_update_batch(p_job_id uuid, p_rows jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp SET statement_timeout = '60s' SET lock_timeout = '10s' AS $$
DECLARE
  j public.product_update_jobs%ROWTYPE;
  i public.product_update_job_items%ROWTYPE;
  p public.products%ROWTYPE;
  r jsonb; item_id uuid; old_typed jsonb; new_typed jsonb; current_value jsonb; actual_value jsonb;
  a int := 0; u int := 0; c int := 0; f int := 0; n int;
BEGIN
  j := public.product_update_v2_job(p_job_id, false);
  IF j.active_chunk_end IS NULL THEN RAISE EXCEPTION 'Lote nao reservado'; END IF;
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Lote invalido'; END IF;
  IF jsonb_array_length(p_rows) NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'Lote deve ter entre 1 e 500 itens'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) x WHERE coalesce(x->>'job_item_id','') = '') THEN RAISE EXCEPTION 'Item sem identificador'; END IF;
  IF (SELECT count(DISTINCT x->>'job_item_id') FROM jsonb_array_elements(p_rows) x) <> jsonb_array_length(p_rows) THEN RAISE EXCEPTION 'Itens duplicados no lote'; END IF;
  UPDATE public.product_update_jobs SET status='processing', started_at=coalesce(started_at,now()) WHERE id=j.id;
  FOR r IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
    item_id := (r->>'job_item_id')::uuid;
    SELECT * INTO i FROM public.product_update_job_items WHERE id=item_id AND job_id=j.id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Item nao pertence ao job'; END IF;
    IF i.row_number<=j.next_row_index OR i.row_number>j.active_chunk_end THEN RAISE EXCEPTION 'Item fora do lote reservado'; END IF;
    IF i.status <> 'pending' THEN CONTINUE; END IF;
    SELECT * INTO p FROM public.products WHERE id=i.product_id FOR UPDATE;
    IF NOT FOUND OR NOT public.product_update_v2_target_allowed(j,i,p,false) THEN
      UPDATE public.product_update_job_items SET status='failed',error_message='Produto, campo ou escopo nao autorizado' WHERE id=i.id;
      f := f+1; CONTINUE;
    END IF;
    BEGIN
      old_typed := public.product_update_v2_typed_value(i.target_field,i.old_value);
      new_typed := public.product_update_v2_typed_value(i.target_field,i.new_value);
      current_value := to_jsonb(p)->i.target_field;
      IF current_value IS NOT DISTINCT FROM new_typed THEN
        UPDATE public.product_update_job_items SET status='unchanged',error_message=NULL WHERE id=i.id;
        u := u+1;
      ELSIF current_value IS DISTINCT FROM old_typed THEN
        UPDATE public.product_update_job_items SET status='conflict',error_message='Valor alterado desde a preparacao do item' WHERE id=i.id;
        c := c+1;
      ELSE
        EXECUTE format('UPDATE public.products AS p SET %1$I = (jsonb_populate_record(NULL::public.products,$1)).%1$I, updated_at=now() WHERE p.id=$2 RETURNING to_jsonb(p)->$3',i.target_field)
          INTO actual_value USING jsonb_build_object(i.target_field,new_typed),p.id,i.target_field;
        GET DIAGNOSTICS n = ROW_COUNT;
        IF n <> 1 OR actual_value IS DISTINCT FROM new_typed THEN RAISE EXCEPTION 'Resultado da escrita diverge' USING ERRCODE='22000'; END IF;
        UPDATE public.product_update_job_items SET status='applied',old_value=old_typed,new_value=new_typed,applied_at=now(),error_message=NULL WHERE id=i.id;
        a := a+1;
      END IF;
    EXCEPTION WHEN data_exception OR integrity_constraint_violation OR undefined_column THEN
      UPDATE public.product_update_job_items SET status='failed',error_message=SQLERRM WHERE id=i.id;
      f := f+1;
    END;
  END LOOP;
  UPDATE public.product_update_jobs SET changed_rows=changed_rows+a,unchanged_rows=unchanged_rows+u,conflict_rows=conflict_rows+c,failed_rows=failed_rows+f WHERE id=j.id;
  RETURN jsonb_build_object('applied',a,'unchanged',u,'conflicts',c,'failed',f);
END;
$$;

CREATE OR REPLACE FUNCTION public.rollback_product_update_batch(p_job_id uuid, p_item_ids uuid[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp SET statement_timeout = '60s' SET lock_timeout = '10s' AS $$
DECLARE
  j public.product_update_jobs%ROWTYPE;
  i public.product_update_job_items%ROWTYPE;
  p public.products%ROWTYPE;
  item_id uuid; old_typed jsonb; new_typed jsonb; current_value jsonb; actual_value jsonb;
  a int := 0; c int := 0; f int := 0; u int := 0; n int; pending bigint; conflicts_total bigint; failed_total bigint;
BEGIN
  j := public.product_update_v2_job(p_job_id,true);
  IF coalesce(cardinality(p_item_ids),0) NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'Lote de rollback deve ter entre 1 e 200 itens'; END IF;
  IF array_position(p_item_ids,NULL::uuid) IS NOT NULL THEN RAISE EXCEPTION 'Item de rollback invalido'; END IF;
  UPDATE public.product_update_jobs SET status='rollback_processing' WHERE id=j.id;
  FOREACH item_id IN ARRAY p_item_ids LOOP
    SELECT * INTO i FROM public.product_update_job_items WHERE id=item_id AND job_id=j.id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Item nao pertence ao job'; END IF;
    IF i.status <> 'applied' OR i.rollback_status IS NOT NULL THEN u := u+1; CONTINUE; END IF;
    SELECT * INTO p FROM public.products WHERE id=i.product_id FOR UPDATE;
    IF NOT FOUND OR NOT public.product_update_v2_target_allowed(j,i,p,true) THEN
      UPDATE public.product_update_job_items SET rollback_status='failed',rollback_error='Produto, campo ou escopo nao autorizado' WHERE id=i.id;
      f := f+1; CONTINUE;
    END IF;
    BEGIN
      old_typed := public.product_update_v2_typed_value(i.target_field,i.old_value);
      new_typed := public.product_update_v2_typed_value(i.target_field,i.new_value);
      current_value := to_jsonb(p)->i.target_field;
      IF current_value IS DISTINCT FROM new_typed THEN
        UPDATE public.product_update_job_items SET rollback_status='conflict',rollback_error='Valor atual diverge do importado' WHERE id=i.id;
        c := c+1;
      ELSE
        EXECUTE format('UPDATE public.products AS p SET %1$I = (jsonb_populate_record(NULL::public.products,$1)).%1$I, updated_at=now() WHERE p.id=$2 RETURNING to_jsonb(p)->$3',i.target_field)
          INTO actual_value USING jsonb_build_object(i.target_field,old_typed),p.id,i.target_field;
        GET DIAGNOSTICS n = ROW_COUNT;
        IF n <> 1 OR actual_value IS DISTINCT FROM old_typed THEN RAISE EXCEPTION 'Resultado do rollback diverge' USING ERRCODE='22000'; END IF;
        UPDATE public.product_update_job_items SET rollback_status='rolled_back',rollback_error=NULL,rolled_back_at=now() WHERE id=i.id;
        a := a+1;
      END IF;
    EXCEPTION WHEN data_exception OR integrity_constraint_violation OR undefined_column THEN
      UPDATE public.product_update_job_items SET rollback_status='failed',rollback_error=SQLERRM WHERE id=i.id;
      f := f+1;
    END;
  END LOOP;
  SELECT count(*) FILTER (WHERE rollback_status IS NULL),count(*) FILTER (WHERE rollback_status='conflict'),count(*) FILTER (WHERE rollback_status='failed')
    INTO pending,conflicts_total,failed_total FROM public.product_update_job_items WHERE job_id=j.id AND status='applied';
  UPDATE public.product_update_jobs SET rollback_restored=rollback_restored+a,rollback_conflicts=rollback_conflicts+c,rollback_failed=rollback_failed+f,
    status=CASE WHEN pending>0 THEN 'rollback_processing' WHEN conflicts_total+failed_total>0 THEN 'partially_rolled_back' ELSE 'rolled_back' END,
    rolled_back_at=CASE WHEN pending=0 THEN now() ELSE NULL END WHERE id=j.id;
  RETURN jsonb_build_object('restored',a,'conflicts',c,'failed',f,'already_processed',u);
END;
$$;

-- Consolida a operacao a partir do historico protegido, nao apenas do ultimo lote.
CREATE OR REPLACE FUNCTION public.finalize_product_update_job_v2(p_job_id uuid, p_error text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp SET statement_timeout = '60s' SET lock_timeout = '10s' AS $$
DECLARE
  j public.product_update_jobs%ROWTYPE;
  a int; u int; c int; f int; pending int; final_status text;
BEGIN
  j := public.product_update_v2_job(p_job_id,false);
  IF p_error IS NULL AND (j.expected_rows IS NULL OR j.next_row_index<>j.expected_rows OR j.active_chunk_end IS NOT NULL) THEN
    RAISE EXCEPTION 'Planilha ainda nao processada integralmente';
  END IF;
  IF p_error IS NOT NULL THEN
    UPDATE public.product_update_job_items SET status='failed',error_message=left(p_error,1000) WHERE job_id=j.id AND status='pending';
  END IF;
  SELECT count(*) FILTER (WHERE status='applied'),count(*) FILTER (WHERE status='unchanged'),count(*) FILTER (WHERE status='conflict'),
    count(*) FILTER (WHERE status='failed'),count(*) FILTER (WHERE status='pending')
  INTO a,u,c,f,pending FROM public.product_update_job_items WHERE job_id=j.id;
  IF pending>0 THEN RAISE EXCEPTION 'Ainda existem itens pendentes'; END IF;
  final_status := CASE WHEN c+f>0 OR p_error IS NOT NULL THEN CASE WHEN a>0 THEN 'partially_completed' ELSE 'failed' END ELSE 'completed' END;
  UPDATE public.product_update_jobs SET status=final_status,changed_rows=a,unchanged_rows=u,conflict_rows=c,failed_rows=f,
    error_message=left(p_error,1000),completed_at=now(),active_chunk_end=NULL WHERE id=j.id;
  RETURN jsonb_build_object('status',final_status,'applied',a,'unchanged',u,'conflicts',c,'failed',f);
END;
$$;

-- Avanca o cursor apenas depois de confirmar que o intervalo nao tem itens pendentes.
CREATE OR REPLACE FUNCTION public.complete_product_update_chunk_v2(p_job_id uuid,p_start integer,p_end integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp SET statement_timeout='60s' SET lock_timeout='10s' AS $$
DECLARE j public.product_update_jobs%ROWTYPE; result jsonb;
BEGIN
  j := public.product_update_v2_job(p_job_id,false);
  IF j.active_chunk_end IS NULL OR p_start IS DISTINCT FROM j.next_row_index OR p_end IS DISTINCT FROM j.active_chunk_end THEN RAISE EXCEPTION 'Intervalo nao reservado'; END IF;
  IF EXISTS (SELECT 1 FROM public.product_update_job_items WHERE job_id=j.id AND status='pending' AND row_number>p_start AND row_number<=p_end) THEN RAISE EXCEPTION 'Lote possui itens pendentes'; END IF;
  UPDATE public.product_update_jobs SET next_row_index=p_end,active_chunk_end=NULL WHERE id=j.id;
  IF p_end=j.expected_rows THEN
    result := public.finalize_product_update_job_v2(j.id,NULL);
    RETURN result || jsonb_build_object('is_completed',true,'next_row_index',p_end);
  END IF;
  RETURN jsonb_build_object('is_completed',false,'next_row_index',p_end);
END;
$$;

-- Helpers nao sao endpoints publicos. RPCs exigem JWT de Master.
REVOKE ALL ON FUNCTION public.product_update_v2_field(text), public.product_update_v2_job(uuid,boolean), public.product_update_v2_target_allowed(public.product_update_jobs,public.product_update_job_items,public.products,boolean), public.product_update_v2_typed_value(text,jsonb), public.guard_product_update_v2_item_insert() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.apply_product_update_batch(uuid,jsonb), public.rollback_product_update_batch(uuid,uuid[]), public.finalize_product_update_job_v2(uuid,text), public.begin_product_update_chunk_v2(uuid,integer,integer,integer), public.complete_product_update_chunk_v2(uuid,integer,integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_product_update_batch(uuid,jsonb), public.rollback_product_update_batch(uuid,uuid[]), public.finalize_product_update_job_v2(uuid,text), public.begin_product_update_chunk_v2(uuid,integer,integer,integer), public.complete_product_update_chunk_v2(uuid,integer,integer) TO authenticated;
COMMIT;
