/** REC-12: estimate by completed sheet rows, never by physical product writes. */
export interface ProgressEstimateInput {
  status: string;
  expectedRows: number | null;
  completedRows: number;
  startedAt: string | null;
  observedAt: number | null;
  connectionError?: boolean;
}
export interface ProgressEstimate {
  rowsPerMinute: number;
  remainingSeconds: number;
}
export function estimateProductUpdateProgress(input: ProgressEstimateInput): ProgressEstimate | null {
  if (input.status !== 'processing' || input.connectionError || input.observedAt === null || !input.startedAt) return null;
  const total = input.expectedRows;
  const done = input.completedRows;
  if (total === null || !Number.isSafeInteger(total) || !Number.isSafeInteger(done) || done <= 0 || done >= total) return null;
  const elapsed = (input.observedAt - Date.parse(input.startedAt)) / 1000;
  if (!Number.isFinite(elapsed) || elapsed < 10) return null;
  const rate = done / elapsed;
  const remainingSeconds = Math.ceil((total - done) / rate);
  if (!Number.isFinite(remainingSeconds) || remainingSeconds <= 0) return null;
  return { rowsPerMinute: rate * 60, remainingSeconds };
}
export function formatEstimatedDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'Calculando…';
  if (seconds < 60) return 'menos de 1 min';
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return `${hours} h${remainder ? ` ${remainder} min` : ''}`;
}
