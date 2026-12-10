-- REC-09 CANDIDATO: instalar apenas em ambiente de teste, depois do REC-08.
-- RPCs V2 continuam sem EXECUTE para service_role; o novo endpoint e limitado
-- a um job aprovado, um plano imutavel e uma transacao por micro-lote.
BEGIN;
-- A migration nao pode sobrescrever uma versao divergente da funcao V2.
DO $verify$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid=to_regprocedure('public.product_update_v2_job(uuid,boolean)')
  AND regexp_replace(p.prosrc,'[[:space:]]+','','g')=regexp_replace($expected$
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
$expected$,'[[:space:]]+','','g')) THEN
  RAISE EXCEPTION 'Definicao V2 divergente da base REC: revise antes de instalar';
 END IF;
END $verify$;
ALTER TABLE public.product_update_jobs
 ADD COLUMN execution_mode text NOT NULL DEFAULT 'browser' CHECK (execution_mode IN ('browser','background')),
 ADD COLUMN worker_revision integer NOT NULL DEFAULT 0 CHECK (worker_revision>=0),
 ADD COLUMN worker_last_progress_at timestamptz;
ALTER TABLE public.product_update_plans ADD COLUMN plan_integrity_hash text;
CREATE INDEX product_update_background_active_idx ON public.product_update_jobs(worker_last_progress_at,id)
 WHERE execution_mode='background' AND status IN ('pending','processing');

CREATE FUNCTION public.product_update_background_owner_allowed(p_owner uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.profiles p JOIN auth.users u ON u.id=p.id
 WHERE p.id=p_owner AND p.role::text='master' AND p.is_active IS TRUE
 AND (u.banned_until IS NULL OR u.banned_until<=now()) AND u.deleted_at IS NULL);
$$;

-- Hash do conteudo imutavel; calculado no selo e na aprovacao, nao em cada lote.
CREATE FUNCTION public.product_update_plan_digest(p_plan_id uuid) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT encode(sha256(convert_to(jsonb_build_object(
 'id',p.id,'owner',p.owner_id,'file',p.file_hash,'file_name',p.file_name,'sheet',p.sheet_name,
 'config',p.configuration,'config_hash',p.config_hash,'metrics',p.metrics,
 'total',p.total_rows,'eligible',p.eligible_rows,'operations',p.operation_count,
 'items',(SELECT coalesce(string_agg(encode(sha256(convert_to(i.payload::text,'UTF8')),'hex'),'' ORDER BY i.id),'')
 FROM public.product_update_plan_items i WHERE i.plan_id=p.id))::text,'UTF8')),'hex')
 FROM public.product_update_plans p WHERE p.id=p_plan_id;
$$;
CREATE OR REPLACE FUNCTION public.seal_product_update_plan(p_plan_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE p public.product_update_plans%ROWTYPE;
BEGIN
 SELECT * INTO p FROM public.product_update_plans WHERE id=p_plan_id FOR UPDATE;
 IF NOT FOUND OR p.status<>'building' OR p.expires_at<=now() OR
  (SELECT count(*) FROM public.product_update_plan_items WHERE plan_id=p.id)<>p.operation_count
 THEN RAISE EXCEPTION 'Plano incompleto ou expirado'; END IF;
 UPDATE public.product_update_plans SET status='sealed',plan_integrity_hash=public.product_update_plan_digest(p.id) WHERE id=p.id;
END; $$;

CREATE OR REPLACE FUNCTION public.product_update_v2_job(p_job_id uuid, p_rollback boolean)
RETURNS public.product_update_jobs LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.product_update_jobs%ROWTYPE;
  c jsonb;
  k text;
  worker_context boolean;
BEGIN
  SELECT * INTO j FROM public.product_update_jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Job nao encontrado'; END IF;
  worker_context := NOT p_rollback AND j.execution_mode = 'background'
    AND coalesce(auth.role(), '') = 'service_role'
    AND current_setting('repvendas.product_update_worker_job', true) IS NOT DISTINCT FROM j.id::text;
  IF worker_context THEN
    IF NOT public.product_update_background_owner_allowed(j.created_by) THEN
      RAISE EXCEPTION 'Autorizacao do operador revogada' USING ERRCODE='42501';
    END IF;
  ELSE
    IF NOT p_rollback AND j.execution_mode = 'background' THEN
      RAISE EXCEPTION 'Job reservado exclusivamente ao worker' USING ERRCODE='42501';
    END IF;
    IF auth.uid() IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id=auth.uid() AND p.role::text='master')
      OR j.created_by IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION 'Master proprietario obrigatorio' USING ERRCODE='42501';
    END IF;
  END IF;
  IF j.security_version <> 2 THEN RAISE EXCEPTION 'Job legado: revisao obrigatoria' USING ERRCODE='42501'; END IF;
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


-- Claim idempotente e autorizacao persistida na mesma transacao.
CREATE FUNCTION public.claim_product_update_background_plan(p_plan_id uuid,p_owner_id uuid,p_file_hash text,p_config_hash text,p_confirmation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE p public.product_update_plans%ROWTYPE; j public.product_update_jobs%ROWTYPE; jid uuid;
BEGIN
 IF coalesce(auth.role(),'')<>'service_role' OR NOT public.product_update_background_owner_allowed(p_owner_id) THEN
  RAISE EXCEPTION 'Operador nao autorizado' USING ERRCODE='42501'; END IF;
 SELECT * INTO p FROM public.product_update_plans WHERE id=p_plan_id FOR UPDATE;
 IF NOT FOUND OR p.owner_id IS DISTINCT FROM p_owner_id OR p.file_hash IS DISTINCT FROM p_file_hash
   OR p.config_hash IS DISTINCT FROM p_config_hash OR p.plan_integrity_hash IS NULL
 THEN RAISE EXCEPTION 'Plano invalido: gere uma nova previa'; END IF;
 IF p.metrics->'criticalConfirmationRequired' IS NULL OR jsonb_typeof(p.metrics->'criticalConfirmationRequired') IS DISTINCT FROM 'boolean' THEN
  RAISE EXCEPTION 'Previa sem confirmacao verificavel: gere novamente'; END IF;
 IF p.metrics->>'criticalConfirmationRequired'='true' AND upper(btrim(coalesce(p_confirmation,'')))<>'ATUALIZAR' THEN
  RAISE EXCEPTION 'Digite ATUALIZAR para confirmar'; END IF;
 IF p.status='claimed' THEN
  SELECT * INTO j FROM public.product_update_jobs WHERE id=p.job_id;
  IF NOT FOUND OR j.created_by IS DISTINCT FROM p_owner_id OR j.execution_mode<>'background' THEN RAISE EXCEPTION 'Plano ja utilizado'; END IF;
  RETURN jsonb_build_object('jobId',j.id,'revision',j.worker_revision,'status',j.status);
 END IF;
 IF p.status<>'sealed' OR p.expires_at<=now() OR p.plan_integrity_hash IS DISTINCT FROM public.product_update_plan_digest(p.id) THEN
  RAISE EXCEPTION 'Plano expirado ou integridade invalida'; END IF;
 jid:=public.claim_product_update_plan(p.id,p_owner_id,p_file_hash,p_config_hash);
 UPDATE public.product_update_jobs SET execution_mode='background',expected_rows=p.eligible_rows,worker_last_progress_at=now() WHERE id=jid;
 RETURN jsonb_build_object('jobId',jid,'revision',0,'status','pending');
END; $$;

-- So a RPC do worker pode inserir auditoria background, e apenas o payload selado.
CREATE FUNCTION public.guard_product_update_background_item() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE j public.product_update_jobs%ROWTYPE; sealed jsonb;
BEGIN
 SELECT * INTO j FROM public.product_update_jobs WHERE id=NEW.job_id;
 IF j.execution_mode IS DISTINCT FROM 'background' THEN RETURN NEW; END IF;
 IF coalesce(auth.role(),'')<>'service_role' OR current_setting('repvendas.product_update_worker_job',true) IS DISTINCT FROM j.id::text THEN
  RAISE EXCEPTION 'Auditoria reservada ao worker' USING ERRCODE='42501'; END IF;
 SELECT i.payload INTO sealed FROM public.product_update_plan_items i JOIN public.product_update_plans p ON p.id=i.plan_id
 WHERE p.job_id=j.id AND p.status='claimed' AND i.product_id=NEW.product_id AND i.target_field=NEW.target_field;
 IF NOT FOUND OR sealed IS DISTINCT FROM jsonb_build_object('row_number',NEW.row_number,'product_id',NEW.product_id,
  'company_id',NEW.company_id,'organization_id',NEW.organization_id,'user_id',NEW.user_id,'brand_snapshot',NEW.brand_snapshot,
  'target_layer',NEW.target_layer,'target_table',NEW.target_table,'target_record_id',NEW.target_record_id,
  'target_field',NEW.target_field,'old_value',NEW.old_value,'new_value',NEW.new_value,'action_type',NEW.action_type) THEN
  RAISE EXCEPTION 'Item diverge do plano selado'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER guard_product_update_background_item BEFORE INSERT ON public.product_update_job_items
FOR EACH ROW EXECUTE FUNCTION public.guard_product_update_background_item();

-- Transacao atomica: reserva, auditoria, apply V2, cursor e revisao. Se o
-- retorno se perder apos commit, a revisao impede repetir o micro-lote.
CREATE FUNCTION public.run_product_update_background_batch(p_job_id uuid,p_revision integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp
SET lock_timeout='10s' SET statement_timeout='60s' AS $$
DECLARE j public.product_update_jobs%ROWTYPE; p public.product_update_plans%ROWTYPE;
  start_row integer; end_row integer; ids jsonb; result jsonb; next_revision integer; finished boolean;
BEGIN
 IF coalesce(auth.role(),'')<>'service_role' THEN RAISE EXCEPTION 'Worker exclusivo' USING ERRCODE='42501'; END IF;
 SELECT * INTO j FROM public.product_update_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND OR j.execution_mode<>'background' OR j.security_version<>2 OR j.status NOT IN ('pending','processing') THEN
  RETURN jsonb_build_object('continue',false,'ignored',true); END IF;
 IF p_revision IS DISTINCT FROM j.worker_revision THEN RETURN jsonb_build_object('continue',false,'stale',true); END IF;
 IF NOT public.product_update_background_owner_allowed(j.created_by) THEN
  UPDATE public.product_update_job_items SET status='failed',error_message='Autorizacao revogada' WHERE job_id=j.id AND status='pending';
  UPDATE public.product_update_jobs SET status=CASE WHEN changed_rows>0 THEN 'partially_completed' ELSE 'failed' END,
    failed_rows=(SELECT count(*) FROM public.product_update_job_items WHERE job_id=j.id AND status='failed'),
    error_message='Autorizacao do operador revogada',completed_at=now(),active_chunk_end=NULL,
    worker_revision=worker_revision+1,worker_last_progress_at=now() WHERE id=j.id;
  RETURN jsonb_build_object('continue',false,'status','authorization_revoked');
 END IF;
 SELECT * INTO p FROM public.product_update_plans WHERE job_id=j.id;
 IF NOT FOUND OR p.owner_id IS DISTINCT FROM j.created_by OR p.status<>'claimed' OR p.plan_integrity_hash IS NULL
  OR p.file_hash IS DISTINCT FROM j.file_hash OR p.eligible_rows IS DISTINCT FROM j.expected_rows
  OR (j.configuration-'previewGeneratedAt') IS DISTINCT FROM ((p.configuration-'previewGeneratedAt')||jsonb_build_object('configHash',p.config_hash,'metrics',p.metrics,'persistedPlanId',p.id))
 THEN RAISE EXCEPTION 'Job diverge do plano aprovado'; END IF;
 PERFORM set_config('repvendas.product_update_worker_job',j.id::text,true);
 PERFORM public.product_update_v2_job(j.id,false);
 start_row:=j.next_row_index;
 IF start_row>=p.eligible_rows THEN RAISE EXCEPTION 'Cursor fora do plano'; END IF;
 end_row:=coalesce(j.active_chunk_end,least(start_row+200,p.eligible_rows));
 IF j.active_chunk_end IS NULL THEN
  PERFORM public.begin_product_update_chunk_v2(j.id,start_row,end_row,p.eligible_rows);
 END IF;
 -- Nunca reaplicar itens classificados. Pendentes preexistentes sao conferidos
 -- com o plano e consumidos primeiro (recuperacao conservadora).
 IF EXISTS(SELECT 1 FROM public.product_update_job_items a WHERE a.job_id=j.id AND a.status='pending' AND
  (a.row_number<=start_row OR a.row_number>end_row OR NOT EXISTS(SELECT 1 FROM public.product_update_plan_items i
    WHERE i.plan_id=p.id AND i.product_id=a.product_id AND i.target_field=a.target_field AND i.row_number=a.row_number
    AND i.payload=jsonb_build_object('row_number',a.row_number,'product_id',a.product_id,'company_id',a.company_id,
      'organization_id',a.organization_id,'user_id',a.user_id,'brand_snapshot',a.brand_snapshot,'target_layer',a.target_layer,
      'target_table',a.target_table,'target_record_id',a.target_record_id,'target_field',a.target_field,
      'old_value',a.old_value,'new_value',a.new_value,'action_type',a.action_type))))
 THEN RAISE EXCEPTION 'Auditoria pendente diverge do plano'; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('job_item_id',q.id)),'[]'::jsonb) INTO ids FROM
  (SELECT id FROM public.product_update_job_items WHERE job_id=j.id AND status='pending' AND row_number>start_row AND row_number<=end_row ORDER BY id LIMIT 200) q;
 IF jsonb_array_length(ids)=0 THEN
  WITH selected AS (
   SELECT i.payload FROM public.product_update_plan_items i WHERE i.plan_id=p.id AND i.row_number>start_row AND i.row_number<=end_row
    AND NOT EXISTS(SELECT 1 FROM public.product_update_job_items a WHERE a.operation_key=j.id::text||':'||i.product_id::text||':'||i.target_field)
   ORDER BY i.row_number,i.id LIMIT 200
  ), inserted AS (
   INSERT INTO public.product_update_job_items(job_id,row_number,product_id,company_id,organization_id,user_id,brand_snapshot,
    target_layer,target_table,target_record_id,target_field,old_value,new_value,action_type,status,security_version,operation_key)
   SELECT j.id,r.row_number,r.product_id,r.company_id,r.organization_id,r.user_id,r.brand_snapshot,
    r.target_layer,r.target_table,r.target_record_id,r.target_field,r.old_value,r.new_value,r.action_type,'pending',2,
    j.id::text||':'||r.product_id::text||':'||r.target_field
   FROM selected s CROSS JOIN LATERAL jsonb_populate_record(NULL::public.product_update_job_items,s.payload) r
   RETURNING id
  ) SELECT coalesce(jsonb_agg(jsonb_build_object('job_item_id',id)),'[]'::jsonb) INTO ids FROM inserted;
 END IF;
 IF jsonb_array_length(ids)>0 THEN PERFORM public.apply_product_update_batch(j.id,ids); END IF;
 finished:=false;
 IF NOT EXISTS(SELECT 1 FROM public.product_update_plan_items i WHERE i.plan_id=p.id AND i.row_number>start_row AND i.row_number<=end_row
    AND NOT EXISTS(SELECT 1 FROM public.product_update_job_items a WHERE a.operation_key=j.id::text||':'||i.product_id::text||':'||i.target_field AND a.status IN ('applied','unchanged','conflict','failed'))) THEN
  result:=public.complete_product_update_chunk_v2(j.id,start_row,end_row);
  finished:=coalesce((result->>'is_completed')::boolean,false);
 END IF;
 UPDATE public.product_update_jobs SET worker_revision=worker_revision+1,worker_last_progress_at=now() WHERE id=j.id RETURNING worker_revision INTO next_revision;
 PERFORM set_config('repvendas.product_update_worker_job','',true);
 RETURN jsonb_build_object('continue',NOT finished,'revision',next_revision,'processedOperations',jsonb_array_length(ids));
END; $$;

REVOKE ALL ON FUNCTION public.product_update_background_owner_allowed(uuid),public.product_update_plan_digest(uuid),public.guard_product_update_background_item(),public.product_update_v2_job(uuid,boolean),public.claim_product_update_background_plan(uuid,uuid,text,text,text),public.run_product_update_background_batch(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.claim_product_update_background_plan(uuid,uuid,text,text,text),public.run_product_update_background_batch(uuid,integer) TO service_role;
-- Nao conceder EXECUTE das RPCs V2 preexistentes ao service_role.
COMMIT;
