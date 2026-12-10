import { canEstimateProductUpdate, getProductUpdateTiming, getProductUpdateGroupTiming, formatProductUpdateDuration } from '../src/modules/product-update-engine/domain/progress-timing';
const t = (seconds: number) => new Date(Date.UTC(2026, 11, 10) + seconds * 1000).toISOString();
const ms = (seconds: number) => Date.parse(t(seconds));
describe('REC-14 timings', () => {
  it('separates queue, elapsed including interruption and committed worker time', () => {
    expect(getProductUpdateTiming({ created_at:t(0), started_at:t(4), completed_at:t(30), active_worker_ms:6000 },ms(100))).toEqual({queueSeconds:4,elapsedSeconds:26,totalSeconds:30,committedWorkerSeconds:6});
  });
  it('shows a queued job without inventing processing time', () => {
    expect(getProductUpdateTiming({created_at:t(0),started_at:null,completed_at:null,observed_at:ms(5)},ms(50))).toEqual({queueSeconds:5,elapsedSeconds:null,totalSeconds:5,committedWorkerSeconds:null});
  });
  it('does not invent historical committed timings', () => {
    expect(getProductUpdateTiming({created_at:t(0),started_at:t(1),completed_at:t(1)},null).committedWorkerSeconds).toBeNull();
    expect(formatProductUpdateDuration(0.3)).toBe('< 1 s');
  });
  it('rejects skew and missing timestamps', () => {
    expect(getProductUpdateTiming({started_at:t(10),completed_at:null},ms(2)).elapsedSeconds).toBeNull();
  });
  it('uses group wall window, not the sum of parallel job times', () => {
    expect(getProductUpdateGroupTiming([
      {created_at:t(0),started_at:t(2),completed_at:t(12),active_worker_ms:9000},
      {created_at:t(0),started_at:t(3),completed_at:t(15),active_worker_ms:10000},
    ],ms(100))).toEqual({queueSeconds:2,elapsedSeconds:13,totalSeconds:15,committedWorkerSeconds:19});
  });
  it('suppresses estimates during pauses, retry wait or stale progress', () => {
    expect(canEstimateProductUpdate({status:'processing',worker_paused:true},ms(10))).toBe(false);
    expect(canEstimateProductUpdate({status:'processing',worker_next_attempt_at:t(20)},ms(10))).toBe(false);
    expect(canEstimateProductUpdate({status:'processing',worker_last_progress_at:t(1)},ms(100))).toBe(false);
    expect(canEstimateProductUpdate({status:'processing',worker_last_progress_at:t(1)},ms(10))).toBe(true);
  });
});
