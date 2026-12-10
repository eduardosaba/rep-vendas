-- REC-16: aggregated catalog owners; only the authenticated Master server path
-- may invoke the service-role RPC. No product writes, no new table grants.
BEGIN;
CREATE FUNCTION public.product_update_eligible_users(
 p_owner_id uuid, p_brands text[], p_user_ids uuid[] DEFAULT NULL,
 p_company_ids uuid[] DEFAULT NULL, p_organization_ids uuid[] DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp SET statement_timeout='30s' AS $$
DECLARE result jsonb;
BEGIN
 IF coalesce(auth.role(),'')<>'service_role' OR NOT public.product_update_background_owner_allowed(p_owner_id) THEN
  RAISE EXCEPTION 'Operador não autorizado' USING ERRCODE='42501';
 END IF;
 IF coalesce(cardinality(p_brands),0) NOT BETWEEN 1 AND 50 OR EXISTS (
  SELECT 1 FROM unnest(p_brands) b WHERE b IS NULL OR btrim(b)='' OR length(b)>128
 ) THEN RAISE EXCEPTION 'Marcas de destino inválidas'; END IF;
 -- Same escaped ILIKE prefilter as fetchProductsByBatches. Aggregate raw stored
 -- brand labels; the server action applies the existing exact JS normalization
 -- before merging counts, so substring matches cannot become eligible.
 SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.id,q.brand),'[]'::jsonb) INTO result
 FROM (
  SELECT u.id,u.full_name,u.email,p.brand,count(*) AS product_count
  FROM public.products p JOIN public.profiles u ON u.id=p.user_id
  WHERE EXISTS (SELECT 1 FROM unnest(p_brands) b
    WHERE p.brand ILIKE ('%'||replace(replace(replace(b,chr(92),chr(92)||chr(92)),'%',chr(92)||'%'),'_',chr(92)||'_')||'%'))
   AND (coalesce(cardinality(p_user_ids),0)=0 OR p.user_id=ANY(p_user_ids))
   AND (coalesce(cardinality(p_company_ids),0)=0 OR p.company_id=ANY(p_company_ids))
   AND (coalesce(cardinality(p_organization_ids),0)=0 OR p.organization_id=ANY(p_organization_ids))
  GROUP BY u.id,u.full_name,u.email,p.brand
 ) q;
 RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION public.product_update_eligible_users(uuid,text[],uuid[],uuid[],uuid[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.product_update_eligible_users(uuid,text[],uuid[],uuid[],uuid[]) TO service_role;
COMMIT;
