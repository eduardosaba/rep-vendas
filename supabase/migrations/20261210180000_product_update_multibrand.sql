-- REC-13 CANDIDATO: uma importacao, um plano e um job por marca canonica.
-- Sem liberar brandScope=all. Instalar somente apos REC-08,09,11 em staging.
BEGIN;
CREATE TABLE public.product_update_imports (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL,
 file_name text NOT NULL, file_hash text NOT NULL CHECK(file_hash~'^[0-9a-f]{64}$'), sheet_name text NOT NULL,
 configuration jsonb NOT NULL, summary jsonb NOT NULL,
 expected_members integer NOT NULL CHECK(expected_members BETWEEN 1 AND 50),
 status text NOT NULL DEFAULT 'building' CHECK(status IN ('building','sealed','claimed','aborted')),
 error_message text, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '2 hours'
);
CREATE INDEX product_update_imports_owner_idx ON public.product_update_imports(owner_id,created_at DESC);
ALTER TABLE public.product_update_plans ADD COLUMN import_id uuid REFERENCES public.product_update_imports(id);
CREATE INDEX product_update_plans_import_idx ON public.product_update_plans(import_id) WHERE import_id IS NOT NULL;
CREATE TABLE public.product_update_import_members (
 import_id uuid NOT NULL REFERENCES public.product_update_imports(id),
 brand text NOT NULL CHECK(brand=upper(btrim(brand)) AND brand<>''),
 eligible_rows integer NOT NULL CHECK(eligible_rows>=0),
 plan_id uuid UNIQUE REFERENCES public.product_update_plans(id),
 preview jsonb NOT NULL,
 PRIMARY KEY(import_id,brand)
);
ALTER TABLE public.product_update_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_update_import_members ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.product_update_imports,public.product_update_import_members FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.product_update_imports,public.product_update_import_members TO service_role;

CREATE FUNCTION public.guard_product_update_import_plan() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE g public.product_update_imports%ROWTYPE;
BEGIN
 IF NEW.import_id IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO g FROM public.product_update_imports WHERE id=NEW.import_id FOR UPDATE;
 IF NOT FOUND OR g.status<>'building' OR g.expires_at<=now() OR NEW.owner_id IS DISTINCT FROM g.owner_id
  OR NEW.file_hash IS DISTINCT FROM g.file_hash OR NEW.sheet_name IS DISTINCT FROM g.sheet_name
  OR NEW.total_rows IS DISTINCT FROM (g.summary->>'totalRows')::integer
  OR EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.configuration->'actions') a WHERE a->>'targetField'='brand')
 THEN RAISE EXCEPTION 'Plano fora da importacao multipla'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER product_update_import_plan_guard BEFORE INSERT ON public.product_update_plans FOR EACH ROW EXECUTE FUNCTION public.guard_product_update_import_plan();

CREATE FUNCTION public.guard_product_update_import_member() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE g public.product_update_imports%ROWTYPE; p public.product_update_plans%ROWTYPE;
BEGIN
 SELECT * INTO g FROM public.product_update_imports WHERE id=NEW.import_id FOR UPDATE;
 IF NOT FOUND OR g.status<>'building' OR g.expires_at<=now() THEN RAISE EXCEPTION 'Importacao indisponivel'; END IF;
 IF NEW.plan_id IS NULL THEN
  IF coalesce((NEW.preview->>'changedFields')::integer,-1)<>0 THEN RAISE EXCEPTION 'Marca com alteracoes exige plano'; END IF;
 ELSE
  SELECT * INTO p FROM public.product_update_plans WHERE id=NEW.plan_id;
  IF NOT FOUND OR p.import_id IS DISTINCT FROM g.id OR p.owner_id IS DISTINCT FROM g.owner_id
   OR p.status<>'sealed' OR p.plan_integrity_hash IS NULL OR p.file_hash IS DISTINCT FROM g.file_hash
   OR p.eligible_rows IS DISTINCT FROM NEW.eligible_rows OR p.operation_count IS DISTINCT FROM (NEW.preview->>'changedFields')::integer
   OR upper(btrim(p.configuration #>> '{brandScope,selectedBrandName}')) IS DISTINCT FROM NEW.brand
  THEN RAISE EXCEPTION 'Membro diverge do plano aprovado'; END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER product_update_import_member_guard BEFORE INSERT ON public.product_update_import_members FOR EACH ROW EXECUTE FUNCTION public.guard_product_update_import_member();

-- A funcao REC-08 continua privada; membros nao podem ser reivindicados fora do grupo.
CREATE OR REPLACE FUNCTION public.claim_product_update_plan(p_plan_id uuid,p_owner_id uuid,p_file_hash text,p_config_hash text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE p public.product_update_plans%ROWTYPE; j uuid;
BEGIN
 SELECT * INTO p FROM public.product_update_plans WHERE id=p_plan_id FOR UPDATE;
 IF NOT FOUND OR p.owner_id IS DISTINCT FROM p_owner_id OR p.status<>'sealed' OR p.expires_at<=now() OR p.file_hash IS DISTINCT FROM p_file_hash OR p.config_hash IS DISTINCT FROM p_config_hash OR NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=p_owner_id AND role::text='master') THEN RAISE EXCEPTION 'Plano inválido, expirado ou já utilizado'; END IF;
 IF p.import_id IS NOT NULL AND current_setting('repvendas.product_update_import_claim',true) IS DISTINCT FROM p.import_id::text THEN
  RAISE EXCEPTION 'Plano de importacao multipla exige aprovacao do grupo' USING ERRCODE='42501'; END IF;
 INSERT INTO public.product_update_jobs(security_version,file_name,file_hash,sheet_name,total_rows,configuration,status,created_by)
 VALUES(2,p.file_name,p.file_hash,p.sheet_name,p.total_rows,p.configuration||jsonb_build_object('configHash',p.config_hash,'metrics',p.metrics,'persistedPlanId',p.id,'previewGeneratedAt',p.created_at),'pending',p.owner_id) RETURNING id INTO j;
 UPDATE public.product_update_plans SET status='claimed',job_id=j WHERE id=p.id;
 RETURN j;
END; $$;

CREATE FUNCTION public.seal_product_update_import(p_import_id uuid,p_owner_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE g public.product_update_imports%ROWTYPE;
BEGIN
 IF coalesce(auth.role(),'')<>'service_role' OR NOT public.product_update_background_owner_allowed(p_owner_id) THEN RAISE EXCEPTION 'Operador nao autorizado' USING ERRCODE='42501'; END IF;
 SELECT * INTO g FROM public.product_update_imports WHERE id=p_import_id FOR UPDATE;
 IF NOT FOUND OR g.owner_id IS DISTINCT FROM p_owner_id OR g.status<>'building' OR g.expires_at<=now()
  OR (SELECT count(*) FROM public.product_update_import_members WHERE import_id=g.id)<>g.expected_members
  OR (SELECT coalesce(sum(eligible_rows),0) FROM public.product_update_import_members WHERE import_id=g.id) IS DISTINCT FROM (g.summary->>'eligibleRows')::bigint
  OR coalesce((g.summary->>'ambiguousRows')::integer,-1)<>0
  OR NOT EXISTS(SELECT 1 FROM public.product_update_import_members WHERE import_id=g.id AND plan_id IS NOT NULL)
  OR EXISTS(SELECT 1 FROM public.product_update_plans p WHERE p.import_id=g.id AND NOT EXISTS(SELECT 1 FROM public.product_update_import_members m WHERE m.import_id=g.id AND m.plan_id=p.id))
 THEN RAISE EXCEPTION 'Importacao incompleta, ambigua, expirada ou sem alteracoes'; END IF;
 IF (SELECT coalesce(sum(p.operation_count),0) FROM public.product_update_plans p WHERE p.import_id=g.id)>250000 THEN RAISE EXCEPTION 'Limite de 250 mil operacoes por importacao'; END IF;
 IF EXISTS(SELECT 1 FROM public.product_update_plan_items i JOIN public.product_update_plans p ON p.id=i.plan_id WHERE p.import_id=g.id GROUP BY i.product_id,i.target_field HAVING count(*)>1) THEN
  RAISE EXCEPTION 'Operacao fisica atribuida a mais de uma marca; gere nova previa'; END IF;
 UPDATE public.product_update_imports SET status='sealed' WHERE id=g.id;
END; $$;

CREATE FUNCTION public.abort_product_update_import(p_import_id uuid,p_owner_id uuid,p_error text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF coalesce(auth.role(),'')<>'service_role' THEN RAISE EXCEPTION 'Operacao exclusiva' USING ERRCODE='42501'; END IF;
 UPDATE public.product_update_imports SET status='aborted',error_message=left(coalesce(p_error,'Previa interrompida'),1000)
 WHERE id=p_import_id AND owner_id=p_owner_id AND status='building';
END; $$;

-- Aprova todos os filhos na mesma transacao. Escritas de produtos sao
-- independentes por job, e portanto NAO atomicas entre marcas.
CREATE FUNCTION public.claim_product_update_import(p_import_id uuid,p_owner_id uuid,p_file_hash text,p_confirmation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE g public.product_update_imports%ROWTYPE; m record; child jsonb; jobs jsonb:='[]'::jsonb;
BEGIN
 IF coalesce(auth.role(),'')<>'service_role' OR NOT public.product_update_background_owner_allowed(p_owner_id) OR upper(btrim(coalesce(p_confirmation,'')))<>'ATUALIZAR' THEN
  RAISE EXCEPTION 'Operador ou confirmacao invalida' USING ERRCODE='42501'; END IF;
 SELECT * INTO g FROM public.product_update_imports WHERE id=p_import_id FOR UPDATE;
 IF NOT FOUND OR g.owner_id IS DISTINCT FROM p_owner_id OR g.file_hash IS DISTINCT FROM p_file_hash OR g.status NOT IN ('sealed','claimed') THEN
  RAISE EXCEPTION 'Importacao indisponivel ou fora do escopo'; END IF;
 IF g.status='sealed' AND g.expires_at<=now() THEN RAISE EXCEPTION 'Importacao expirada'; END IF;
 IF EXISTS(SELECT 1 FROM public.product_update_plan_items i JOIN public.product_update_plans p ON p.id=i.plan_id WHERE p.import_id=g.id GROUP BY i.product_id,i.target_field HAVING count(*)>1) THEN
  RAISE EXCEPTION 'Operacao fisica duplicada entre marcas'; END IF;
 PERFORM set_config('repvendas.product_update_import_claim',g.id::text,true);
 FOR m IN SELECT mbr.brand,p.id,p.file_hash,p.config_hash FROM public.product_update_import_members mbr
  JOIN public.product_update_plans p ON p.id=mbr.plan_id WHERE mbr.import_id=g.id AND p.import_id=g.id ORDER BY mbr.brand
 LOOP
  child:=public.claim_product_update_background_plan(m.id,p_owner_id,m.file_hash,m.config_hash,p_confirmation);
  jobs:=jobs||jsonb_build_array(child||jsonb_build_object('brand',m.brand));
 END LOOP;
 IF jsonb_array_length(jobs)=0 THEN RAISE EXCEPTION 'Nenhum plano aprovado'; END IF;
 UPDATE public.product_update_imports SET status='claimed' WHERE id=g.id;
 PERFORM set_config('repvendas.product_update_import_claim','',true);
 RETURN jsonb_build_object('importId',g.id,'jobs',jobs);
END; $$;

REVOKE ALL ON FUNCTION public.guard_product_update_import_plan(),public.guard_product_update_import_member(),public.seal_product_update_import(uuid,uuid),public.abort_product_update_import(uuid,uuid,text),public.claim_product_update_import(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.seal_product_update_import(uuid,uuid),public.abort_product_update_import(uuid,uuid,text),public.claim_product_update_import(uuid,uuid,text,text) TO service_role;
COMMIT;
