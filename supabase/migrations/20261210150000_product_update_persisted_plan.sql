-- REC-08 candidate: additive, private, disabled by default at application layer.
BEGIN;
CREATE TABLE public.product_update_plans (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL,
 file_name text NOT NULL, sheet_name text NOT NULL, file_hash text NOT NULL,
 config_hash text NOT NULL, configuration jsonb NOT NULL, metrics jsonb NOT NULL,
 total_rows integer NOT NULL CHECK(total_rows>0), eligible_rows integer NOT NULL CHECK(eligible_rows>0 AND eligible_rows<=total_rows),
 operation_count integer NOT NULL CHECK(operation_count BETWEEN 1 AND 250000),
 status text NOT NULL DEFAULT 'building' CHECK(status IN ('building','sealed','claimed')),
 job_id uuid UNIQUE REFERENCES public.product_update_jobs(id),
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '2 hours'
);
CREATE TABLE public.product_update_plan_items (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 plan_id uuid NOT NULL REFERENCES public.product_update_plans(id) ON DELETE CASCADE,
 row_number integer NOT NULL CHECK(row_number>0), product_id uuid NOT NULL, target_field text NOT NULL,
 payload jsonb NOT NULL, UNIQUE(plan_id,product_id,target_field),
 CHECK(payload->>'product_id'=product_id::text AND payload->>'target_field'=target_field AND (payload->>'row_number')::int=row_number)
);
CREATE INDEX product_update_plan_items_range ON public.product_update_plan_items(plan_id,row_number,id);
ALTER TABLE public.product_update_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_update_plan_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.product_update_plans,public.product_update_plan_items FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,DELETE ON public.product_update_plans TO service_role;
GRANT SELECT,INSERT ON public.product_update_plan_items TO service_role;
GRANT USAGE,SELECT ON SEQUENCE public.product_update_plan_items_id_seq TO service_role;
CREATE FUNCTION public.guard_product_update_plan_delete() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF OLD.status<>'building' THEN RAISE EXCEPTION 'Plano selado não pode ser excluído'; END IF;
 RETURN OLD;
END; $$;
CREATE TRIGGER product_update_plan_delete_guard BEFORE DELETE ON public.product_update_plans FOR EACH ROW EXECUTE FUNCTION public.guard_product_update_plan_delete();
REVOKE ALL ON FUNCTION public.guard_product_update_plan_delete() FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION public.guard_product_update_plan_item() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE p public.product_update_plans%ROWTYPE;
BEGIN
 SELECT * INTO p FROM public.product_update_plans WHERE id=NEW.plan_id FOR UPDATE;
 IF NOT FOUND OR p.status<>'building' OR p.expires_at<=now() OR NEW.row_number>p.eligible_rows THEN RAISE EXCEPTION 'Plano indisponível para inserção'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER product_update_plan_item_guard BEFORE INSERT ON public.product_update_plan_items FOR EACH ROW EXECUTE FUNCTION public.guard_product_update_plan_item();
CREATE FUNCTION public.seal_product_update_plan(p_plan_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE p public.product_update_plans%ROWTYPE;
BEGIN
 SELECT * INTO p FROM public.product_update_plans WHERE id=p_plan_id FOR UPDATE;
 IF NOT FOUND OR p.status<>'building' OR p.expires_at<=now() OR (SELECT count(*) FROM public.product_update_plan_items WHERE plan_id=p.id)<>p.operation_count THEN RAISE EXCEPTION 'Plano incompleto ou expirado'; END IF;
 UPDATE public.product_update_plans SET status='sealed' WHERE id=p.id;
END; $$;
CREATE FUNCTION public.claim_product_update_plan(p_plan_id uuid,p_owner_id uuid,p_file_hash text,p_config_hash text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE p public.product_update_plans%ROWTYPE; j uuid;
BEGIN
 SELECT * INTO p FROM public.product_update_plans WHERE id=p_plan_id FOR UPDATE;
 IF NOT FOUND OR p.owner_id IS DISTINCT FROM p_owner_id OR p.status<>'sealed' OR p.expires_at<=now() OR p.file_hash IS DISTINCT FROM p_file_hash OR p.config_hash IS DISTINCT FROM p_config_hash OR NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=p_owner_id AND role::text='master') THEN RAISE EXCEPTION 'Plano inválido, expirado ou já utilizado'; END IF;
 INSERT INTO public.product_update_jobs(security_version,file_name,file_hash,sheet_name,total_rows,configuration,status,created_by)
 VALUES(2,p.file_name,p.file_hash,p.sheet_name,p.total_rows,p.configuration||jsonb_build_object('configHash',p.config_hash,'metrics',p.metrics,'persistedPlanId',p.id,'previewGeneratedAt',p.created_at),'pending',p.owner_id) RETURNING id INTO j;
 UPDATE public.product_update_plans SET status='claimed',job_id=j WHERE id=p.id;
 RETURN j;
END; $$;
REVOKE ALL ON FUNCTION public.guard_product_update_plan_item(),public.seal_product_update_plan(uuid),public.claim_product_update_plan(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.seal_product_update_plan(uuid),public.claim_product_update_plan(uuid,uuid,text,text) TO service_role;
COMMIT;
