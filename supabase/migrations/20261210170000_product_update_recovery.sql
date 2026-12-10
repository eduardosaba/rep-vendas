-- REC-11 CANDIDATO: recuperacao duravel, depois do REC-09, somente staging.
BEGIN;
ALTER TABLE public.product_update_jobs
 ADD COLUMN worker_attempts integer NOT NULL DEFAULT 0 CHECK(worker_attempts>=0),
 ADD COLUMN worker_resume_count integer NOT NULL DEFAULT 0 CHECK(worker_resume_count>=0),
 ADD COLUMN worker_paused boolean NOT NULL DEFAULT false,
 ADD COLUMN worker_next_attempt_at timestamptz,
 ADD COLUMN worker_last_dispatch_at timestamptz,
 ADD COLUMN worker_last_error text;
CREATE TABLE public.product_update_background_attempts (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 job_id uuid NOT NULL REFERENCES public.product_update_jobs(id),
 revision integer NOT NULL CHECK(revision>=0),
 kind text NOT NULL CHECK(kind IN ('error','resume','terminate')),
 detail text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(job_id,revision,kind)
);
ALTER TABLE public.product_update_background_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.product_update_background_attempts FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.product_update_background_attempts TO service_role;

CREATE OR REPLACE FUNCTION public.run_product_update_background_batch(p_job_id uuid,p_revision integer)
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
 IF j.worker_paused OR (j.worker_next_attempt_at IS NOT NULL AND j.worker_next_attempt_at>now()) THEN
  RETURN jsonb_build_object('continue',false,'waiting',true); END IF;
 IF NOT public.product_update_background_owner_allowed(j.created_by) THEN
  UPDATE public.product_update_job_items SET status='failed',error_message='Autorizacao revogada' WHERE job_id=j.id AND status='pending';
  UPDATE public.product_update_jobs SET status=CASE WHEN changed_rows>0 THEN 'partially_completed' ELSE 'failed' END,
    failed_rows=(SELECT count(*) FROM public.product_update_job_items WHERE job_id=j.id AND status='failed'),
    error_message='Autorizacao do operador revogada',completed_at=now(),active_chunk_end=NULL,
    worker_revision=worker_revision+1,worker_last_progress_at=now(),worker_paused=false,worker_next_attempt_at=NULL WHERE id=j.id;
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
 UPDATE public.product_update_jobs SET worker_revision=worker_revision+1,worker_last_progress_at=now(),worker_attempts=0,worker_next_attempt_at=NULL,worker_last_error=NULL WHERE id=j.id RETURNING worker_revision INTO next_revision;
 PERFORM set_config('repvendas.product_update_worker_job','',true);
 RETURN jsonb_build_object('continue',NOT finished,'revision',next_revision,'processedOperations',jsonb_array_length(ids));
END; $$;

-- CAS tambem no registro do erro: uma resposta perdida depois do commit
-- nao pode marcar como falho um micro-lote que ja avancou.
CREATE FUNCTION public.record_product_update_background_error(p_job_id uuid,p_revision integer,p_error text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp SET lock_timeout='10s' AS $$
DECLARE j public.product_update_jobs%ROWTYPE; attempts integer; paused boolean; message text;
BEGIN
 IF coalesce(auth.role(),'')<>'service_role' THEN RAISE EXCEPTION 'Worker exclusivo' USING ERRCODE='42501'; END IF;
 SELECT * INTO j FROM public.product_update_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND OR j.execution_mode<>'background' OR j.security_version<>2 OR j.status NOT IN ('pending','processing')
  OR j.worker_revision IS DISTINCT FROM p_revision OR j.worker_paused
 THEN RETURN jsonb_build_object('continue',false,'ignored',true); END IF;
 attempts:=j.worker_attempts+1;
 paused:=attempts>=5;
 message:=left(coalesce(nullif(p_error,''),'Falha do worker'),1000);
 INSERT INTO public.product_update_background_attempts(job_id,revision,kind,detail) VALUES(j.id,j.worker_revision,'error',message);
 UPDATE public.product_update_jobs SET worker_attempts=attempts,worker_paused=paused,worker_last_error=message,
   worker_revision=worker_revision+1,
   worker_next_attempt_at=CASE WHEN paused THEN NULL ELSE now()+make_interval(secs=>least(300,15*power(2,attempts-1))::integer) END
 WHERE id=j.id;
 RETURN jsonb_build_object('continue',false,'paused',paused,'retryScheduled',NOT paused);
END; $$;

-- A linha do job funciona como outbox duravel. SKIP LOCKED evita disputar
-- micro-lote ativo. Um despacho perdido torna-se elegivel apos 90 segundos.
CREATE FUNCTION public.take_due_product_update_background_jobs()
RETURNS TABLE(job_id uuid, revision integer) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF coalesce(auth.role(),'')<>'service_role' THEN RAISE EXCEPTION 'Worker exclusivo' USING ERRCODE='42501'; END IF;
 RETURN QUERY WITH due AS (
  SELECT j.id FROM public.product_update_jobs j WHERE j.execution_mode='background' AND j.security_version=2
   AND j.status IN ('pending','processing') AND NOT j.worker_paused
   AND (j.worker_next_attempt_at IS NULL OR j.worker_next_attempt_at<=now())
   AND (j.worker_last_dispatch_at IS NULL OR j.worker_last_dispatch_at<=now()-interval '90 seconds')
   AND (j.worker_next_attempt_at IS NOT NULL OR j.worker_last_progress_at IS NULL OR j.worker_last_progress_at<=now()-interval '90 seconds')
  ORDER BY coalesce(j.worker_next_attempt_at,j.worker_last_progress_at,j.created_at),j.id LIMIT 25 FOR UPDATE SKIP LOCKED
 ) UPDATE public.product_update_jobs j SET worker_last_dispatch_at=now() FROM due WHERE j.id=due.id RETURNING j.id,j.worker_revision;
END; $$;

-- Retoma apenas jobs nao terminais do proprietario Master ativo. A revisao
-- invalida eventos atrasados; nunca limpar o cursor/reserva manualmente.
CREATE FUNCTION public.resume_product_update_background_job(p_job_id uuid,p_owner_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp SET lock_timeout='10s' AS $$
DECLARE j public.product_update_jobs%ROWTYPE; rev integer;
BEGIN
 IF coalesce(auth.role(),'')<>'service_role' OR NOT public.product_update_background_owner_allowed(p_owner_id) THEN
  RAISE EXCEPTION 'Operador nao autorizado' USING ERRCODE='42501'; END IF;
 SELECT * INTO j FROM public.product_update_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND OR j.created_by IS DISTINCT FROM p_owner_id OR j.execution_mode<>'background' OR j.security_version<>2
  OR j.status NOT IN ('pending','processing') THEN RAISE EXCEPTION 'Job indisponivel para retomada'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.product_update_plans p WHERE p.job_id=j.id AND p.owner_id=p_owner_id AND p.status='claimed' AND p.plan_integrity_hash IS NOT NULL) THEN
  RAISE EXCEPTION 'Plano aprovado indisponivel'; END IF;
 IF NOT j.worker_paused AND j.worker_next_attempt_at IS NULL AND j.worker_last_progress_at>now()-interval '90 seconds' THEN
  RAISE EXCEPTION 'Job com progresso recente; aguarde o worker'; END IF;
 INSERT INTO public.product_update_background_attempts(job_id,revision,kind,detail) VALUES(j.id,j.worker_revision,'resume','Retomada solicitada pelo proprietario');
 UPDATE public.product_update_jobs SET worker_revision=worker_revision+1,worker_resume_count=worker_resume_count+1,
  worker_attempts=0,worker_paused=false,worker_next_attempt_at=NULL,worker_last_error=NULL,worker_last_dispatch_at=now(),worker_last_progress_at=now()
 WHERE id=j.id RETURNING worker_revision INTO rev;
 RETURN jsonb_build_object('jobId',j.id,'revision',rev);
END; $$;

-- Opcao explicita para encerrar um job e permitir rollback do que foi aplicado.
-- O lock espera o micro-lote atual; eventos posteriores nao podem escrever.
CREATE FUNCTION public.terminate_product_update_background_job(p_job_id uuid,p_owner_id uuid,p_confirmation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp SET lock_timeout='10s' AS $$
DECLARE j public.product_update_jobs%ROWTYPE; result jsonb;
BEGIN
 IF coalesce(auth.role(),'')<>'service_role' OR NOT public.product_update_background_owner_allowed(p_owner_id)
  OR upper(btrim(coalesce(p_confirmation,'')))<>'ENCERRAR' THEN RAISE EXCEPTION 'Operador ou confirmacao invalida' USING ERRCODE='42501'; END IF;
 SELECT * INTO j FROM public.product_update_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND OR j.created_by IS DISTINCT FROM p_owner_id OR j.execution_mode<>'background' OR j.security_version<>2
  OR j.status NOT IN ('pending','processing') THEN RAISE EXCEPTION 'Job indisponivel para encerramento'; END IF;
 PERFORM set_config('repvendas.product_update_worker_job',j.id::text,true);
 result:=public.finalize_product_update_job_v2(j.id,'Encerrado explicitamente pelo operador; linhas restantes nao executadas.');
 INSERT INTO public.product_update_background_attempts(job_id,revision,kind,detail) VALUES(j.id,j.worker_revision,'terminate','Encerrado pelo proprietario');
 UPDATE public.product_update_jobs SET worker_revision=worker_revision+1,worker_paused=false,worker_next_attempt_at=NULL,worker_last_progress_at=now() WHERE id=j.id;
 PERFORM set_config('repvendas.product_update_worker_job','',true);
 RETURN result;
END; $$;

REVOKE ALL ON FUNCTION public.record_product_update_background_error(uuid,integer,text),public.take_due_product_update_background_jobs(),public.resume_product_update_background_job(uuid,uuid),public.terminate_product_update_background_job(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.record_product_update_background_error(uuid,integer,text),public.take_due_product_update_background_jobs(),public.resume_product_update_background_job(uuid,uuid),public.terminate_product_update_background_job(uuid,uuid,text) TO service_role;
COMMIT;
