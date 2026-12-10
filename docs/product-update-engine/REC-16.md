# REC-16 — Seleção de representantes por marca

Candidato sobre REC-13. Requer migration 20261210200000_product_update_eligible_users.sql aplicada em staging antes do código. Não exige REC-14 em execução; aplicar patches na ordem de entrega (14, 16). Não publica nem altera catálogos. Não use `supabase db push` automaticamente.

- Etapa 5 consulta proprietários reais dos produtos para as marcas canônicas de destino, incluindo inativos. Contagem agregada no PostgreSQL; filtragem exata pelo mesmo normalizador do motor no servidor. Sem carregar produtos no navegador, sem truncar no limite padrão de linhas do PostgREST (JSON agregado). Contagem não indica quantas operações serão aplicadas.
- A lista usa `products.user_id` e perfil correspondente, preservando contas que são proprietárias mesmo se a função do perfil não for `representative`. Não confundir com relacionamento de distribuição de marca ou permissão de empresa. A união de marcas é usada em importações múltiplas; a execução continua filtrando cada marca, sem criar vínculo/produto.
- RPC exclusivamente service_role e valida operador Master ativo (helper REC-09). Server Action autentica usuário real e não permite impersonação. Backend rejeita seleção específica que não pertença à união das marcas no preview, inclusive tentativas de enviar IDs manipulados. Escopo global permanece como antes, inclusive produtos sem proprietário. As guardas de escrita, hash e plano selado não mudam. Não reavaliar/expandir plano aprovado na execução.
- Não adiciona índice: validar plano de consulta em staging com catálogos reais e medir custo antes de propor índice. A consulta tem timeout. Busca e seleção são locais sobre a lista agregada. Erro não substitui a lista por todos os perfis.

## Testes
`pnpm exec jest __tests__/product-update-eligible-users.test.ts --runInBand`, `pnpm typecheck`, `pnpm build`.
- Marca única: BOSS não deve selecionar HUGO/HUGO BOSS por substring. Conferir nomes canônicos conforme etapa 4. Catálogo só com inativos também aparece. Confirmar contagem via banco.
- Múltiplas marcas: A possui BOSS, B possui LEVIS, C possui ambas, D nenhuma. A/B/C aparecem, D não. Selecionar A/B e conferir planos isolados. Alterar marca voltando à etapa 4, confirmar seleção e preview invalidados; erro de rede não permite seleção específica antiga.
- Seleção de todos, busca, limpeza, ausência de usuários, consulta RPC por anon/authenticated negada. Testar Master desativado, impersonação, escopo empresa/organização/usuário (quando autorizado pela matriz existente), IDs manipulados no preview. Não habilitar novos escopos nesta versão.
- Regredir REC-08/09/11/13, confirmar rollback isolado e que global não perde produtos sem proprietário. Sem deploy até aprovação.
