-- ============================================================
-- RepVendas - Smart Product Update Engine
-- SEC-01A - Hardening de privilégios
-- ============================================================

BEGIN;

-- 1. Garantir que RLS esteja habilitado

ALTER TABLE public.product_update_jobs
    ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.product_update_job_items
    ENABLE ROW LEVEL SECURITY;


-- 2. Remover acesso anônimo às tabelas de processamento

REVOKE ALL PRIVILEGES
ON TABLE
    public.product_update_jobs,
    public.product_update_job_items
FROM PUBLIC, anon;


-- 3. Remover privilégios administrativos desnecessários

REVOKE TRUNCATE, TRIGGER, REFERENCES
ON TABLE
    public.product_update_jobs,
    public.product_update_job_items
FROM authenticated;


-- 4. Proteger a execução da RPC de atualização

REVOKE ALL PRIVILEGES
ON FUNCTION public.apply_product_update_batch(uuid, jsonb)
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.apply_product_update_batch(uuid, jsonb)
TO authenticated;


-- 5. Proteger a execução da RPC de rollback

REVOKE ALL PRIVILEGES
ON FUNCTION public.rollback_product_update_batch(uuid, uuid[])
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.rollback_product_update_batch(uuid, uuid[])
TO authenticated;


-- 6. Documentar a finalidade das tabelas

COMMENT ON TABLE public.product_update_jobs IS
'Historico de processamentos do Smart Product Update Engine.';

COMMENT ON TABLE public.product_update_job_items IS
'Itens de processamento e auditoria das alteracoes de produtos.';

COMMIT;