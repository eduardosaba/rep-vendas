import { NextResponse } from 'next/server';
import { getOwnedJobProgressAction, listOwnedProductUpdateJobsAction, getOwnedProductUpdateImportAction, listOwnedProductUpdateImportsAction } from '@/modules/product-update-engine/application/actions';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  if (params.get('imports') === '1') {
    const result = await listOwnedProductUpdateImportsAction();
    return NextResponse.json(result, { status: result.error ? 403 : 200, headers });
  }
  if (params.has('importId')) {
    const result = await getOwnedProductUpdateImportAction(params.get('importId') || '');
    return NextResponse.json(result || { error: 'Importação indisponível.' }, { status: result ? 200 : 404, headers });
  }
  if (params.get('recent') === '1') {
    const result = await listOwnedProductUpdateJobsAction();
    return NextResponse.json(result, { status: result.error ? 403 : 200, headers });
  }
  const jobId = params.get('jobId') || '';
  const progress = await getOwnedJobProgressAction(jobId);
  if (!progress) return NextResponse.json({ error: 'Progresso indisponível.' }, { status: 404, headers });
  return NextResponse.json(progress, { headers });
}
