'use client';

import { useEffect, useState } from 'react';
import { formatProductUpdateDuration, getProductUpdateTiming, getProductUpdateGroupTiming, canEstimateProductUpdate } from '@/modules/product-update-engine/domain/progress-timing';
import { estimateProductUpdateProgress, formatEstimatedDuration } from '@/modules/product-update-engine/domain/progress-estimate';
import type { MultiBrandImportProgress, OwnedJobProgress } from '@/modules/product-update-engine/domain/types';

const base = '/admin/produtos/atualizacao-inteligente';
const active = new Set(['pending', 'processing', 'rollback_processing']);
const labels: Record<string, string> = { pending: 'Aguardando', processing: 'Processando', completed: 'Concluído',
  partially_completed: 'Concluído parcialmente', failed: 'Falhou', rollback_processing: 'Revertendo',
  rolled_back: 'Revertido', partially_rolled_back: 'Revertido parcialmente' };
function statusLabel(progress: OwnedJobProgress | null) {
  if (!progress) return 'Sem operações propostas';
  if (active.has(progress.status) && progress.worker_paused) return 'Pausado — revisão necessária';
  if (active.has(progress.status) && progress.worker_next_attempt_at) return 'Aguardando nova tentativa';
  return labels[progress.status] || progress.status;
}
export default function ProductUpdateGroupMonitorPage() {
  const [id, setId] = useState('');
  const [group, setGroup] = useState<MultiBrandImportProgress | null>(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [observedAt, setObservedAt] = useState<number | null>(null);
  useEffect(() => {
    const value = new URL(window.location.href).searchParams.get('importId') || '';
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) setId(value);
    else setError('Identificador de importação inválido.');
  }, []);
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    async function poll() {
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 10000);
      try {
        const response = await fetch(`${base}/progress?importId=${encodeURIComponent(id)}`, { cache: 'no-store', signal: controller.signal });
        if (response.status === 404) { if (!cancelled) { setError('Importação indisponível ou sem autorização.'); setGroup(null); } return; }
        if (!response.ok) throw new Error('Consulta indisponível');
        const data: MultiBrandImportProgress = await response.json();
        if (cancelled) return;
        setGroup(data); setObservedAt(Date.now()); setError('');
        if (!data.members.some(m => m.progress && active.has(m.progress.status))) return;
      } catch { if (!cancelled) setError('Conexão indisponível. Os últimos contadores podem estar desatualizados.'); }
      finally { clearTimeout(timeout); }
      if (!cancelled) timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => { cancelled = true; controller?.abort(); if (timer !== undefined) clearTimeout(timer); };
  }, [id, refresh]);
  const members = group?.members || [];
  const total = members.reduce((sum,m) => sum + m.eligibleRows, 0);
  const done = members.reduce((sum,m) => sum + Math.min(m.eligibleRows, Math.max(0, m.progress?.next_row_index ?? (m.jobId ? 0 : m.eligibleRows))), 0);
  const jobs = members.filter(m => m.jobId);
  const timedJobs = jobs.map(m => m.progress).filter((p): p is OwnedJobProgress => p !== null);
  const timing = timedJobs.length === jobs.length ? getProductUpdateGroupTiming(timedJobs, observedAt) : null;
  const activeJobs = timedJobs.filter(p => active.has(p.status));
  const estimates = activeJobs.map(p => estimateProductUpdateProgress({status: canEstimateProductUpdate(p, p.observed_at ?? observedAt) ? p.status : 'waiting', expectedRows: p.expected_rows, completedRows: p.next_row_index, startedAt: p.started_at, observedAt: p.observed_at ?? observedAt, connectionError: !!error}));
  const groupEstimate = estimates.length && estimates.every(e => e !== null) ? Math.max(...estimates.map(e => e!.remainingSeconds)) : null;
  const running = jobs.some(m => m.progress && active.has(m.progress.status));
  const completed = jobs.length > 0 && jobs.every(m => m.progress?.status === 'completed');
  const paused = jobs.filter(m => m.progress?.worker_paused && active.has(m.progress.status)).length;
  const percent = completed ? 100 : total ? Math.min(99, Math.floor(done / total * 100)) : 0;
  const applied = jobs.reduce((sum,m) => sum + (m.progress?.changed_rows || 0),0);
  const failures = jobs.reduce((sum,m) => sum + (m.progress?.failed_rows || 0),0);
  const conflicts = jobs.reduce((sum,m) => sum + (m.progress?.conflict_rows || 0),0);
  const status = running ? (paused ? `Em andamento · ${paused} job(s) pausado(s)` : 'Em andamento') : completed ? 'Concluído' : jobs.every(m => m.progress?.status === 'failed') ? 'Falhou' : 'Encerrado com resultados distintos / reversões';
  return <main className="mx-auto max-w-5xl space-y-5 p-4 md:p-8">
    <div className="flex flex-wrap items-center justify-between gap-3"><h1 className="text-2xl font-bold">Monitor de múltiplas marcas</h1>
      <a className="text-sm text-indigo-600 underline" href={`${base}/monitor`}>Voltar ao monitor de jobs</a>
    </div>
    <button type="button" className="rounded border px-3 py-2 text-sm" onClick={() => setRefresh(n => n + 1)}>Atualizar consultas</button>
    {error && <p role="alert" className="text-sm text-rose-600">{error}</p>}
    {!group && !error && <p role="status">Consultando importação…</p>}
    {group && <>
      <section className="space-y-3 rounded-xl border p-4">
        <h2 className="font-semibold">{group.fileName}</h2><p className="text-sm">{status} · {jobs.length} job(s) · {members.length} marca(s)</p>
        {timing && !error && <p className="text-sm text-slate-500">Fila até primeiro job: {formatProductUpdateDuration(timing.queueSeconds)} · Janela de execução: {formatProductUpdateDuration(timing.elapsedSeconds)} · Total do grupo: {formatProductUpdateDuration(timing.totalSeconds)} · Soma dos lotes confirmados: {formatProductUpdateDuration(timing.committedWorkerSeconds)}</p>}
        {groupEstimate !== null && !error && <p className="text-sm text-slate-500">Estimativa do grupo (maior ETA individual; pressupõe ritmo paralelo estável): {formatEstimatedDuration(groupEstimate)}</p>}
        <p className="text-sm">{done} de {total} linhas atribuídas concluídas ou sem operações propostas · {percent}%</p>
        <progress className="w-full" max={100} value={percent} />
        <div className="grid grid-cols-3 gap-3">{[['Aplicadas',applied],['Falhas',failures],['Conflitos',conflicts]].map(([label,value]) => <div key={label} className="rounded border p-3 text-sm"><p>{label}</p><strong>{value}</strong></div>)}</div>
        <p className="text-xs text-slate-500">Linhas fora da atribuição: {group.summary.totalRows - group.summary.eligibleRows}. As marcas são executadas independentemente; uma falha não desfaz as demais.</p>
      </section>
      {members.map(member => <section className="rounded-xl border p-4 space-y-2" key={member.brand}>
        <div className="flex flex-wrap justify-between gap-2"><h2 className="font-semibold">{member.brand}</h2><span className="text-sm">{statusLabel(member.progress)}</span></div>
        <p className="text-sm">{member.eligibleRows} linhas · {member.changedFields} operações aprovadas · {member.notFoundRows} não encontradas · {member.invalidRows} inválidas</p>
        {member.progress && <>
          <p className="text-sm">{member.progress.next_row_index}/{member.eligibleRows} linhas · {member.progress.changed_rows} aplicadas · {member.progress.failed_rows} falhas · {member.progress.conflict_rows} conflitos</p>
          {!error && <p className="text-xs text-slate-500">Fila: {formatProductUpdateDuration(getProductUpdateTiming(member.progress, observedAt).queueSeconds)} · Decorrido: {formatProductUpdateDuration(getProductUpdateTiming(member.progress, observedAt).elapsedSeconds)} · Lotes confirmados: {formatProductUpdateDuration(getProductUpdateTiming(member.progress, observedAt).committedWorkerSeconds)}</p>}
          {member.progress.error_message && <p role="alert" className="text-sm text-rose-600">{member.progress.error_message}</p>}
          {member.progress.worker_last_error && <p className="text-sm text-amber-700">{member.progress.worker_last_error}</p>}
          <a className="text-sm text-indigo-600 underline" href={`${base}/monitor?jobId=${encodeURIComponent(member.jobId!)}`}>Abrir job — detalhes, retomada e rollback individual</a>
        </>}
      </section>)}
    </>}
  </main>;
}
