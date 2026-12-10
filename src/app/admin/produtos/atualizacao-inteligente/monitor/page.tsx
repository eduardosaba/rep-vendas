'use client';

import { useEffect, useState } from 'react';
import { estimateProductUpdateProgress, formatEstimatedDuration } from '@/modules/product-update-engine/domain/progress-estimate';
import { formatProductUpdateDuration, getProductUpdateTiming } from '@/modules/product-update-engine/domain/progress-timing';
import { resumeOwnedProductUpdateAction, terminateOwnedProductUpdateAction, rollbackJobAction } from '@/modules/product-update-engine/application/actions';
import type { OwnedJobProgress } from '@/modules/product-update-engine/domain/types';

type RecentJob = OwnedJobProgress & { id: string; file_name: string; created_at: string };
const base = '/admin/produtos/atualizacao-inteligente';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const active = new Set(['pending', 'processing', 'rollback_processing']);
const labels: Record<string, string> = {
  pending: 'Aguardando', processing: 'Processando', completed: 'Concluído',
  partially_completed: 'Concluído parcialmente', failed: 'Falhou',
  rolled_back: 'Revertido', partially_rolled_back: 'Revertido parcialmente', rollback_processing: 'Reversão em andamento',
};

export default function ProductUpdateMonitorPage() {
  const [selected, setSelected] = useState('');
  const [jobs, setJobs] = useState<RecentJob[]>([]);
  const [imports, setImports] = useState<{ id: string; file_name: string; created_at: string }[]>([]);
  const [progress, setProgress] = useState<OwnedJobProgress | null>(null);
  const [listError, setListError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [observedAt, setObservedAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [controlMessage, setControlMessage] = useState('');

  useEffect(() => {
    const id = new URL(window.location.href).searchParams.get('jobId');
    if (id && uuid.test(id)) setSelected(id);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    const timeout = setTimeout(() => controller.abort(), 10000);
    async function load() {
      try {
        const response = await fetch(`${base}/progress?recent=1`, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('Não foi possível consultar seus processamentos.');
        const data: { jobs: RecentJob[] } = await response.json();
        if (!cancelled) { setJobs(data.jobs); setListError(''); }
      } catch {
        if (!cancelled) { setJobs([]); setListError('Lista indisponível. Confira sua sessão e tente novamente.'); }
      } finally { clearTimeout(timeout); }
    }
    void load();
    return () => { cancelled = true; controller.abort(); clearTimeout(timeout); };
  }, [refresh]);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    const timeout = setTimeout(() => controller.abort(), 10000);
    fetch(`${base}/progress?imports=1`, { cache: 'no-store', signal: controller.signal })
      .then(response => response.ok ? response.json() : { imports: [] })
      .then(data => { if (!cancelled) setImports(Array.isArray(data.imports) ? data.imports : []); })
      .catch(() => { if (!cancelled) setImports([]); })
      .finally(() => clearTimeout(timeout));
    return () => { cancelled = true; controller.abort(); clearTimeout(timeout); };
  }, [refresh]);

  useEffect(() => {
    setProgress(null); setDetailError(''); setObservedAt(null);
    if (!selected) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    async function poll() {
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 10000);
      try {
        const response = await fetch(`${base}/progress?jobId=${encodeURIComponent(selected)}`, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) {
          if (response.status === 404) {
            if (!cancelled) { setProgress(null); setDetailError('Job indisponível ou sem autorização.'); }
            return;
          }
          throw new Error('Falha de consulta');
        }
        const data: OwnedJobProgress = await response.json();
        if (cancelled) return;
        setProgress(data); setObservedAt(data.observed_at ?? Date.now()); setDetailError('');
        if (!active.has(data.status)) return;
      } catch {
        if (cancelled) return;
        setDetailError('Conexão indisponível. Os últimos contadores podem estar desatualizados.');
      } finally { clearTimeout(timeout); }
      if (!cancelled) timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => { cancelled = true; controller?.abort(); if (timer !== undefined) clearTimeout(timer); };
  }, [selected, refresh]);

  function openJob(id: string) {
    if (!uuid.test(id)) return;
    setSelected(id); setProgress(null); setObservedAt(null); setDetailError(''); setControlMessage('');
    const url = new URL(window.location.href);
    url.searchParams.set('jobId', id);
    window.history.replaceState(null, '', url);
    setRefresh(n => n + 1);
  }
  const bgActive = progress?.execution_mode === 'background' && ['pending', 'processing'].includes(progress.status);
  const stale = !!progress?.worker_last_progress_at && observedAt !== null && observedAt - Date.parse(progress.worker_last_progress_at) >= 90000;
  const canResume = bgActive && progress?.worker_controls_enabled && (progress.worker_paused || stale || !!progress.worker_next_attempt_at);
  async function manageJob(kind: 'resume' | 'terminate' | 'rollback') {
    if (!selected || busy) return;
    const id = selected;
    let confirmation = '';
    if (kind === 'terminate') {
      confirmation = window.prompt('Digite ENCERRAR para parar os próximos lotes. Alterações já aplicadas não serão desfeitas.') || '';
      if (confirmation.trim().toUpperCase() !== 'ENCERRAR') return;
    }
    if (kind === 'rollback' && !window.confirm('Reverter somente alterações efetivamente aplicadas neste job?')) return;
    setBusy(true); setControlMessage('');
    try {
      if (kind === 'rollback') {
        const result = await rollbackJobAction(id);
        setControlMessage(`Reversão: ${result.rolledBack} restaurados, ${result.conflicts} conflitos. ${result.errors.join('; ')}`);
      } else {
        const result = kind === 'resume' ? await resumeOwnedProductUpdateAction(id) : await terminateOwnedProductUpdateAction(id, confirmation);
        setControlMessage(
    result.success
        ? (
            'warning' in result &&
            typeof result.warning === 'string'
                ? result.warning
                : kind === 'resume'
                    ? 'Retomada registrada.'
                    : 'Rollback registrado.'
        )
        : (
            'error' in result &&
            typeof result.error === 'string'
                ? result.error
                : 'Operação não confirmada.'
        )
);
      }
    } catch { setControlMessage('Falha de comunicação. Confira o estado do job antes de repetir.'); }
    finally { setBusy(false); setRefresh(n => n + 1); }
  }
  const timing = progress ? getProductUpdateTiming(progress, observedAt) : null;
  const expected = progress?.expected_rows ?? 0;
  const percent = progress?.status === 'completed' ? 100 : expected > 0 && progress
    ? Math.max(0, Math.min(99, Math.floor(100 * progress.next_row_index / expected))) : 0;
  const estimate = progress ? estimateProductUpdateProgress({
    status: progress.worker_paused || progress.worker_next_attempt_at || stale ? 'waiting' : progress.status, expectedRows: progress.expected_rows, completedRows: progress.next_row_index,
    startedAt: progress.started_at, observedAt, connectionError: !!detailError,
  }) : null;
  return (
    <main className="mx-auto max-w-5xl space-y-6 p-4 md:p-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h1 className="text-2xl font-bold">Monitor de atualizações</h1><p className="text-sm text-slate-500">Seus últimos 50 jobs V2. Acompanhamento e recuperação autorizada.</p></div>
        <a href={base} className="text-sm text-indigo-600 underline">Voltar à atualização</a>
      </div>
      <p className="rounded-lg border border-amber-200 p-3 text-sm dark:border-amber-900">Jobs iniciados no modo background continuam sem o assistente aberto. Jobs no modo navegador ainda dependem da página de execução. Consulte o estado persistido antes de repetir uma atualização.</p>
      <button type="button" onClick={() => setRefresh(n => n + 1)} className="rounded-lg border px-3 py-2 text-sm">Atualizar consultas</button>
      {listError && <p role="alert" className="text-sm text-rose-600">{listError}</p>}
      {!!imports.length && <div className="space-y-2 rounded-xl border p-4">
        <h2 className="font-semibold">Importações de múltiplas marcas</h2>
        {imports.map(group => <a key={group.id} className="block rounded border p-3 text-sm text-indigo-600 dark:text-indigo-400" href={`${base}/monitor/grupo?importId=${encodeURIComponent(group.id)}`}>{group.file_name} · {new Date(group.created_at).toLocaleString('pt-BR')} — acompanhar grupo</a>)}
      </div>}
      <div className="space-y-2 rounded-xl border p-4">
        <h2 className="font-semibold">Processamentos recentes</h2>
        {!jobs.length && !listError && <p className="text-sm text-slate-500">Nenhum job listado.</p>}
        {jobs.map(job => <button type="button" key={job.id} disabled={busy} onClick={() => openJob(job.id)} aria-pressed={selected === job.id} className={`block w-full rounded-lg border p-3 text-left text-sm ${selected === job.id ? 'border-indigo-500' : ''}`}>
          <span className="block font-semibold">{job.file_name}</span>
          <span className="text-slate-500">{new Date(job.created_at).toLocaleString('pt-BR')} · {labels[job.status] || job.status}</span>
        </button>)}
      </div>
      {selected && <section className="space-y-4 rounded-xl border p-4" aria-label="Progresso do job">
        <h2 className="font-semibold">Detalhes do processamento</h2>
        <p className="break-all font-mono text-xs text-slate-500">{selected}</p>
        {detailError && <p role="alert" className="text-sm text-rose-600">{detailError}</p>}
        {!progress && !detailError && <p role="status" className="text-sm">Consultando progresso…</p>}
        {progress && <>
          <p className="font-semibold">{bgActive && progress.worker_paused ? 'Pausado — revisão necessária' : bgActive && progress.worker_next_attempt_at ? 'Aguardando nova tentativa' : bgActive && stale ? 'Sem progresso recente — recuperação pendente' : (labels[progress.status] || progress.status)}</p>
          {progress.execution_mode === 'background' && <div className="text-sm space-y-1">
            <p>Modo background · revisão {progress.worker_revision ?? 0} · tentativas consecutivas {progress.worker_attempts ?? 0} · retomadas {progress.worker_resume_count ?? 0}</p>
            {progress.worker_last_progress_at && <p>Último avanço: {new Date(progress.worker_last_progress_at).toLocaleString('pt-BR')}</p>}
            {progress.worker_next_attempt_at && <p>Nova tentativa a partir de {new Date(progress.worker_next_attempt_at).toLocaleString('pt-BR')}</p>}
            {progress.worker_last_error && <p role="alert" className="text-amber-700 dark:text-amber-300">{progress.worker_last_error}</p>}
          </div>}
          {timing && !detailError && <div className="text-sm text-slate-500 space-y-1">
            <p>Fila: {formatProductUpdateDuration(timing.queueSeconds)} · Decorrido (inclui pausas): {formatProductUpdateDuration(timing.elapsedSeconds)} · Total: {formatProductUpdateDuration(timing.totalSeconds)}</p>
            {progress.execution_mode === 'background' && <p>Tempo em lotes confirmados: {formatProductUpdateDuration(timing.committedWorkerSeconds)}{timing.committedWorkerSeconds === null ? ' (sem medição histórica)' : ' (exclui espera, tentativas falhas e interrupções)'}</p>}
          </div>}
          <p className="text-sm">Linhas concluídas: {progress.next_row_index}/{expected || 'a confirmar'} · {percent}%</p>
          {progress.status === 'processing' && !detailError && !progress.worker_paused && !progress.worker_next_attempt_at && !stale && <p className="text-sm text-slate-500">{estimate ? `Ritmo médio decorrido: ${estimate.rowsPerMinute.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} linhas/min · Tempo restante estimado: ${formatEstimatedDuration(estimate.remainingSeconds)}` : 'Calculando ritmo e tempo restante após a conclusão dos primeiros lotes…'}</p>}
          <progress className="w-full" max={100} value={percent} aria-label="Linhas concluídas" />
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            {[['Aplicadas', progress.changed_rows], ['Sem alteração (RPC)', progress.unchanged_rows], ['Falhas', progress.failed_rows], ['Conflitos', progress.conflict_rows]].map(([label, value]) => <div key={label} className="rounded-lg border p-3"><p className="text-xs text-slate-500">{label}</p><p className="text-xl font-bold">{value}</p></div>)}
          </div>
          <div className="flex flex-wrap gap-2">
            {canResume && <button type="button" disabled={busy || !!detailError} onClick={() => void manageJob('resume')} className="rounded-lg border px-3 py-2 text-sm">Retomar com segurança</button>}
            {bgActive && progress.worker_controls_enabled && <button type="button" disabled={busy || !!detailError} onClick={() => void manageJob('terminate')} className="rounded-lg border border-rose-300 px-3 py-2 text-sm text-rose-700">Encerrar processamento</button>}
            {['completed','partially_completed','failed','partially_rolled_back','rollback_processing'].includes(progress.status) && progress.changed_rows > 0 && <button type="button" disabled={busy || !!detailError} onClick={() => void manageJob('rollback')} className="rounded-lg border px-3 py-2 text-sm">Desfazer alterações deste job</button>}
          </div>
          {controlMessage && <p role="status" className="text-sm">{controlMessage}</p>}
          {progress.error_message && <p role="alert" className="text-sm text-rose-600">{progress.error_message}</p>}
          {observedAt !== null && <p className="text-xs text-slate-500">Última consulta: {new Date(observedAt).toLocaleTimeString('pt-BR')}</p>}
        </>}
      </section>}
    </main>
  );
}
