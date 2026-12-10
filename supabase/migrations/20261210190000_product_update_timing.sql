-- REC-14: precise wall timestamps and committed background batch duration.
-- No historical backfill, product writes, or changes to existing grants.
BEGIN;
-- Fail closed if the installed REC-11 worker differs from the exported baseline.
DO $check$
DECLARE actual text;
BEGIN
 SELECT md5(btrim(replace(prosrc,chr(13),''),E' \n\t')) INTO actual
 FROM pg_catalog.pg_proc WHERE oid=to_regprocedure('public.run_product_update_background_batch(uuid,integer)');
 IF actual IS DISTINCT FROM 'f77e69a806efb043a314cdb18a0135f0' THEN
   RAISE EXCEPTION 'REC-14: worker REC-11 diverge da base; comparar pg_get_functiondef antes de aplicar';
 END IF;
END;
$check$;
ALTER TABLE public.product_update_jobs ADD COLUMN active_worker_ms bigint
 CHECK (active_worker_ms >= 0);
COMMENT ON COLUMN public.product_update_jobs.active_worker_ms IS
 'Duration of successful committed background batches only; NULL for legacy/incomplete measurement. Excludes queue, retries and downtime.';
-- now() is transaction-scoped. Only replace timestamps on original execution
-- transitions; rollback and already-closed jobs retain the original timestamps.
CREATE FUNCTION public.product_update_v2_wall_timestamps() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF NEW.security_version=2 THEN
   IF OLD.started_at IS NULL AND NEW.started_at IS NOT NULL THEN
     NEW.started_at:=clock_timestamp();
   END IF;
   IF OLD.status IN ('pending','processing') AND NEW.status IN ('completed','partially_completed','failed')
      AND NEW.completed_at IS NOT NULL THEN
     NEW.completed_at:=clock_timestamp();
   END IF;
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER product_update_v2_wall_timestamps
 BEFORE UPDATE OF started_at,completed_at ON public.product_update_jobs
 FOR EACH ROW EXECUTE FUNCTION public.product_update_v2_wall_timestamps();
REVOKE ALL ON FUNCTION public.product_update_v2_wall_timestamps() FROM PUBLIC,anon,authenticated,service_role;

-- Same REC-11 worker, with timing only. CREATE OR REPLACE preserves ACL.
CREATE OR REPLACE FUNCTION public.run_product_update_background_batch(p_job_id uuid,p_revision integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp
SET lock_timeout='10s' SET statement_timeout='60s' AS $$
DECLARE j public.product_update_jobs%ROWTYPE; p public.product_update_plans%ROWTYPE;
  start_row integer; end_row integer; ids jsonb; result jsonb; next_revision integer; finished boolean; batch_started_at timestamptz;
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
 batch_started_at:=clock_timestamp();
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
 UPDATE public.product_update_jobs SET worker_revision=worker_revision+1,worker_last_progress_at=clock_timestamp(),worker_attempts=0,worker_next_attempt_at=NULL,worker_last_error=NULL,
   active_worker_ms=CASE WHEN j.started_at IS NULL OR j.active_worker_ms IS NOT NULL THEN
     coalesce(j.active_worker_ms,0)+greatest(0,round(extract(epoch FROM (clock_timestamp()-batch_started_at))*1000)::bigint)
     ELSE NULL END
 WHERE id=j.id RETURNING worker_revision INTO next_revision;
 PERFORM set_config('repvendas.product_update_worker_job','',true);
 RETURN jsonb_build_object('continue',NOT finished,'revision',next_revision,'processedOperations',jsonb_array_length(ids));
END; $$;
COMMIT;
