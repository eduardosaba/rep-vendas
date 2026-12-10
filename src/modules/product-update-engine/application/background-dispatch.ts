import 'server-only';
import { inngest } from '@/inngest/client';

export const PRODUCT_UPDATE_EVENT = 'product-update/background.requested';

export function backgroundProductUpdateEnabled(): boolean {
  return process.env.PRODUCT_UPDATE_PERSISTED_PLAN === 'true' &&
    process.env.PRODUCT_UPDATE_BACKGROUND_ENABLED === 'true';
}

export function resumeProductUpdateEnabled(): boolean {
  return backgroundProductUpdateEnabled() && process.env.PRODUCT_UPDATE_RESUME_ENABLED === 'true';
}

export function multiBrandProductUpdateEnabled(): boolean {
  return resumeProductUpdateEnabled() && process.env.PRODUCT_UPDATE_MULTIBRAND_ENABLED === 'true';
}

export async function dispatchProductUpdate(jobId: string, revision: number): Promise<void> {
  if (!backgroundProductUpdateEnabled()) throw new Error('Processamento em background desativado.');
  await inngest.send({ name: PRODUCT_UPDATE_EVENT, data: { jobId, revision } });
}

export async function dispatchProductUpdates(jobs: { jobId: string; revision: number }[]): Promise<void> {
  if (!backgroundProductUpdateEnabled()) throw new Error('Processamento em background desativado.');
  if (jobs.length) await inngest.send(jobs.map(job => ({ name: PRODUCT_UPDATE_EVENT, data: { jobId: job.jobId, revision: job.revision } })));
}
