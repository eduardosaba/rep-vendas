# REC-14 — Medição de tempo

Candidato preparado sobre o export REC-base-20261210-141537.zip + REC-08/09/11/13. Não é homologação nem autorização para deploy. A migration 20261210190000_product_update_timing.sql deve ser revisada/aplicada em staging antes de iniciar o código atualizado. Ela verifica o hash do corpo do worker REC-11 instalado e falha se divergir. Não edita migrations já aplicadas; não reescreve histórico; não altera produtos nem permissões do worker. Não contorne o hash em caso de erro.

## Semântica
- `started_at`/`completed_at`: relógio real nas transições da execução V2; rollback não altera os tempos originais. `created_at` é criação do job, não início do upload/preview.
- Fila: criação até início (ou até encerramento/consulta se não iniciou). Decorrido: início até fim/consulta, inclui pausas. Total: criação até fim/consulta.
- `active_worker_ms`: soma de micro-lotes confirmados a partir da primeira execução após a migration. Não é CPU, nem inclui tentativas abortadas, tempo de fila, recuperação ou todo o overhead do Inngest. Histórico anterior fica NULL. A medição não é retroativa. Sem alteração dos contadores de negócio.
- Grupo: janela entre primeiro início e último fim, total desde o primeiro job criado; soma de lotes por marca pode exceder a janela quando houver paralelismo. ETA continua aproximada, baseada em linhas concluídas/tempo decorrido (inclui pausas já ocorridas); não se usa quantidade de escritas como linhas. ETA oculta enquanto pausado, em espera, sem progresso recente ou sem conexão. ETA consolidada somente quando todas as tarefas ativas possuem estimativa; usa maior ETA, hipótese de ritmo paralelo estável, não uma garantia.

## Validação local
- Conferir `git apply --check`; revisar diff e estado da worktree. Parar servidores e confirmar ausência de jobs ativos antes de aplicar a migration em ambiente isolado. Não executar `supabase db push`/repair automaticamente.
- `pnpm exec jest __tests__/product-update-timing.test.ts --runInBand`, `pnpm typecheck`, `pnpm build`.
- Testar job pequeno que termine em uma transação, job de vários lotes, interrupção/retomada e rollback. Confirmar timestamps e contador de tempo não alterado após rollback. Comparar com relógio externo; tempos SQL e duração Inngest não são equivalentes.
- Testar grupo de duas marcas, uma em espera/pausa, e job histórico com tempo zero. Não inventar medição retroativa.

Consulta somente leitura:
```sql
SELECT id,file_name,status,execution_mode,created_at,started_at,completed_at,
  started_at-created_at AS fila,completed_at-started_at AS decorrido,
  completed_at-created_at AS total,active_worker_ms,worker_revision,worker_resume_count
FROM public.product_update_jobs WHERE security_version=2 ORDER BY created_at DESC LIMIT 10;
```
