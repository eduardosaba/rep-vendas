import { inngest } from '../client';
import { createAdminClient } from '@/lib/supabase/admin';
import { backgroundProductUpdateEnabled, resumeProductUpdateEnabled, PRODUCT_UPDATE_EVENT } from '@/modules/product-update-engine/application/background-dispatch';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type BatchResult = { continue: boolean; revision?: number; ignored?: boolean; stale?: boolean; status?: string };

export const processProductUpdate = inngest.createFunction(
  { id: 'product-update-background-v2', name: 'Atualização Inteligente V2', retries: 3,
    concurrency: { limit: 1, key: 'event.data.jobId' } },
  { event: PRODUCT_UPDATE_EVENT },
  async ({ event, step }) => {
    if (!backgroundProductUpdateEnabled()) return { disabled: true };
    const { jobId, revision } = event.data;
    if (typeof jobId !== 'string' || !uuid.test(jobId) || !Number.isSafeInteger(revision) || revision < 0) {
      return { ignored: true };
    }
    const result = await step.run('apply-approved-microbatch', async (): Promise<BatchResult> => {
      if (!backgroundProductUpdateEnabled()) return { continue: false };
      const { data, error } = await createAdminClient().rpc('run_product_update_background_batch', {
        p_job_id: jobId, p_revision: revision,
      });
      if (error) {
        if (!resumeProductUpdateEnabled()) throw new Error(error.message);
        const recorded = await createAdminClient().rpc('record_product_update_background_error', {
          p_job_id: jobId, p_revision: revision, p_error: error.message.slice(0, 1000),
        });
        if (recorded.error) throw new Error(recorded.error.message);
        return recorded.data as BatchResult;
      }
      if (!data || typeof data.continue !== 'boolean') throw new Error('Resposta inválida do worker.');
      return data as BatchResult;
    });
    if (result.continue && typeof result.revision === 'number' && Number.isSafeInteger(result.revision) && result.revision > revision) {
      await step.sendEvent('dispatch-next-microbatch', { name: PRODUCT_UPDATE_EVENT, data: { jobId, revision: result.revision } });
    }
    return result;
  }
);

// Persistent jobs act as an outbox, independent of event delivery and browser.
export const recoverProductUpdates = inngest.createFunction(
  { id: 'product-update-recovery-v2', name: 'Recuperar atualizações interrompidas', retries: 2 },
  { cron: '*/2 * * * *' },
  async ({ step }) => {
    if (!resumeProductUpdateEnabled()) return { disabled: true };
    const jobs = await step.run('claim-due-dispatches', async () => {
      const { data, error } = await createAdminClient().rpc('take_due_product_update_background_jobs');
      if (error) throw new Error(error.message);
      return (data || []) as { job_id: string; revision: number }[];
    });
    if (jobs.length && resumeProductUpdateEnabled()) {
      await step.sendEvent('redispatch-due-jobs', jobs.map(job => ({ name: PRODUCT_UPDATE_EVENT, data: { jobId: job.job_id, revision: job.revision } })));
    }
    return { dispatched: jobs.length };
  }
);
