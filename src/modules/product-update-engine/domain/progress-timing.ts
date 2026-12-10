/** REC-14: wall durations include downtime; committed worker time does not. */
export interface TimingInput {
  created_at?: string;
  started_at: string | null;
  completed_at: string | null;
  active_worker_ms?: number | null;
  observed_at?: number;
}
const parse = (value?: string | null): number | null => {
  if (!value) return null;
  const n = Date.parse(value);
  return Number.isFinite(n) ? n : null;
};
const diff = (a: number | null, b: number | null): number | null =>
  a !== null && b !== null && b >= a ? (b - a) / 1000 : null;
export function getProductUpdateTiming(job: TimingInput, observedAt: number | null) {
  const created = parse(job.created_at), started = parse(job.started_at), completed = parse(job.completed_at);
  const observed = job.observed_at ?? observedAt;
  const now = observed !== null && Number.isFinite(observed) ? observed : null;
  const end = completed ?? now;
  return {
    queueSeconds: diff(created, started ?? end),
    elapsedSeconds: diff(started, end),
    totalSeconds: diff(created, end),
    committedWorkerSeconds: typeof job.active_worker_ms === 'number' && Number.isFinite(job.active_worker_ms) && job.active_worker_ms >= 0 ? job.active_worker_ms / 1000 : null,
  };
}
/** Parallel jobs: wall time is not the sum of individual job durations. */
export function getProductUpdateGroupTiming(jobs: TimingInput[], observedAt: number | null) {
  if (!jobs.length) return null;
  const created = jobs.map(j => parse(j.created_at));
  const started = jobs.map(j => parse(j.started_at));
  const completed = jobs.map(j => parse(j.completed_at));
  const active = jobs.map(j => getProductUpdateTiming(j, observedAt).committedWorkerSeconds);
  const firstCreated = created.every(v => v !== null) ? Math.min(...created as number[]) : null;
  const knownStarts = started.filter((v): v is number => v !== null);
  const firstStart = knownStarts.length ? Math.min(...knownStarts) : null;
  const observed = jobs.map(j => j.observed_at ?? observedAt).filter((v): v is number => v !== null && Number.isFinite(v));
  const lastEnd = completed.every(v => v !== null) ? Math.max(...completed as number[]) : observed.length ? Math.max(...observed) : null;
  return { queueSeconds: diff(firstCreated, firstStart ?? lastEnd), elapsedSeconds: diff(firstStart, lastEnd), totalSeconds: diff(firstCreated, lastEnd),
    committedWorkerSeconds: active.every(v => v !== null) ? (active as number[]).reduce((a,b) => a+b,0) : null };
}
export function formatProductUpdateDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds === 0) return '0 s (valor registrado)';
  if (seconds < 1) return '< 1 s';
  if (seconds < 60) return `${seconds.toLocaleString('pt-BR', { maximumFractionDigits: 2 })} s`;
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600), m = Math.floor(whole % 3600 / 60), s = whole % 60;
  return `${h ? `${h} h ` : ''}${m} min ${s} s`;
}
export function canEstimateProductUpdate(job: {status: string; worker_paused?: boolean; worker_next_attempt_at?: string | null; worker_last_progress_at?: string | null}, observedAt: number | null): boolean {
  const last = parse(job.worker_last_progress_at);
  return job.status === 'processing' && !job.worker_paused && !job.worker_next_attempt_at &&
    (last === null || observedAt === null || observedAt - last < 90000);
}
