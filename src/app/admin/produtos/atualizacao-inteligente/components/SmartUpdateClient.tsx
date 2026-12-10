'use client';

import React, { useState, useMemo } from 'react';
import { toast } from 'sonner';
import {
  FileSpreadsheet,
  Upload,
  CheckCircle2,
  AlertTriangle,
  ArrowRight,
  RefreshCw,
  Plus,
  Trash2,
  HelpCircle,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import {
  analyzeSpreadsheetAction,
  detectDestinationBrandsAction,
  getEligibleProductUpdateUsersAction,
  createJobAction,
  previewMultiBrandAction,
  createMultiBrandJobsAction,
  getJobFailuresAction,
  previewEngineAction,
  processBatchChunkAction,
  rollbackJobAction,
} from '@/modules/product-update-engine/application/actions';
import { estimateProductUpdateProgress, formatEstimatedDuration } from '@/modules/product-update-engine/domain/progress-estimate';
import { canEstimateProductUpdate, formatProductUpdateDuration, getProductUpdateTiming } from '@/modules/product-update-engine/domain/progress-timing';
import { retainEligibleCatalogOwners, type EligibleCatalogOwner } from '@/modules/product-update-engine/domain/eligible-users';
import { UPDATE_FIELD_REGISTRY, TargetLayer, getFieldDefinition } from '@/modules/product-update-engine/domain/field-registry';
import {
  AnalyzeSpreadsheetResult,
  EngineConfiguration,
  NormalizerRule,
  OwnedJobProgress,
  ProductUpdateTerminalSummary,
  PreviewEngineResult,
  MultiBrandPreviewResult,
  StructuredOperationType,
  ValueSourceType,
} from '@/modules/product-update-engine/domain/types';

interface SmartUpdateClientProps {
  availableCompanies: { id: string; name: string }[];
  availableBrands?: { id: string; name: string }[];
  availableScopes?: string[];
  userRole?: string;
  currentUserId?: string;
  multiBrandEnabled?: boolean;
}

export function SmartUpdateClient({
  availableBrands = [],
  multiBrandEnabled = false,
}: SmartUpdateClientProps) {
  // Step Tracker State
  const [step, setStep] = useState<number>(1);
  const [maxUnlockedStep, setMaxUnlockedStep] = useState<number>(1);

  const advanceToStep = (nextStep: number) => {
    setMaxUnlockedStep((current) => Math.max(current, nextStep));
    setStep(nextStep);
  };

  const handleStepClick = (targetStep: number) => {
    if (isExecuting || isPreviewing || (step === 7 && executionError)) return;
    if (targetStep <= maxUnlockedStep) {
      setStep(targetStep);
    }
  };

  // Step 1 State: File & Sheet Analysis
  const [file, setFile] = useState<File | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analyzeData, setAnalyzeData] = useState<AnalyzeSpreadsheetResult | null>(null);
  const [selectedSheet, setSelectedSheet] = useState<string>('');

  // Step 2 State: Identification (Spreadsheet Column -> DB Field)
  const [spreadsheetColumn, setSpreadsheetColumn] = useState<string>('');
  const [dbField, setDbField] = useState<'reference_code' | 'reference_id' | 'sku' | 'barcode'>('reference_code');
  const [normalizations, setNormalizations] = useState<NormalizerRule[]>(['trim', 'uppercase']);

  // Step 3 State: Actions to Update
  const [actions, setActions] = useState<{
    targetLayer: TargetLayer;
    targetField: string;
    operation: StructuredOperationType;
    valueSource: ValueSourceType;
    sourceColumn?: string;
    fixedValue?: any;
  }[]>([
    {
      targetLayer: 'global',
      targetField: 'price',
      operation: 'set',
      valueSource: 'spreadsheet',
      sourceColumn: '',
    },
  ]);

  // Step 4 State: Brand Filter (Spreadsheet Rows Filter)
  const [selectedBrandName, setSelectedBrandName] = useState<string>('');
  const [sourceBrandValue, setSourceBrandValue] = useState('');
  const [inferredBrands, setInferredBrands] = useState<string[]>([]);
  const [isDetectingBrand, setIsDetectingBrand] = useState(false);
  const [spreadsheetBrandColumn, setSpreadsheetBrandColumn] = useState<string>('');
  const [multiMode, setMultiMode] = useState(false);
  const [multiMappings, setMultiMappings] = useState<Record<string, string[]>>({});
  const [multiDetecting, setMultiDetecting] = useState<string | null>(null);
  const [multiPreview, setMultiPreview] = useState<MultiBrandPreviewResult | null>(null);
  const [multiSnapshot, setMultiSnapshot] = useState<{ file: File; signature: string } | null>(null);

  // Step 5 State: User Scope (Destination Products Filter)
  const [userFilterMode, setUserFilterMode] = useState<'all' | 'specific'>('all');
  const [selectedUsers, setSelectedUsers] = useState<string[]>([]);
  const [eligibleResult, setEligibleResult] = useState<{key:string; owners:EligibleCatalogOwner[]; error?:string} | null>(null);
  const [eligibleLoading, setEligibleLoading] = useState(false);
  const [eligibleRefresh, setEligibleRefresh] = useState(0);
  const [ownerSearch, setOwnerSearch] = useState('');

  // Step 6 State: Preview Results
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewResult, setPreviewResult] = useState<PreviewEngineResult | null>(null);
  const [previewSnapshot, setPreviewSnapshot] = useState<{ file: File; config: string } | null>(null);
  const [confirmationInput, setConfirmationInput] = useState('');
  const [omitUnmatched, setOmitUnmatched] = useState(true);
  const [omitNoChanges, setOmitNoChanges] = useState(true);

  // Step 7 State: Execution Progress
  const [jobId, setJobId] = useState<string | null>(null);
  const [isExecuting, setIsExecuting] = useState(false);
  const [progressPercent, setProgressPercent] = useState(0);
  const [execStats, setExecStats] = useState({ processed: 0, applied: 0, skipped: 0, failed: 0 });

  const [executionMessage, setExecutionMessage] = useState('');
  const [executionError, setExecutionError] = useState<string | null>(null);
  const [liveProgress, setLiveProgress] = useState<OwnedJobProgress | null>(null);
  const [terminalSummary, setTerminalSummary] = useState<ProductUpdateTerminalSummary | null>(null);
  const [progressObservedAt, setProgressObservedAt] = useState<number | null>(null);
  const [progressConnectionError, setProgressConnectionError] = useState(false);

  // Step 8 State: Rollback & Failure Details
  const [isRollingBack, setIsRollingBack] = useState(false);
  const [rollbackResult, setRollbackResult] = useState<{ success: boolean; rolledBack: number; conflicts: number; errors: string[] } | null>(null);
  const [showManualModal, setShowManualModal] = useState(false);
  const [showFailureDetails, setShowFailureDetails] = useState(false);
  const [jobFailures, setJobFailures] = useState<{ rowNumber: number; targetField: string; oldValue: any; newValue: any; errorMessage: string; status: string }[]>([]);

  React.useEffect(() => {
    if (step === 8 && jobId) {
      getJobFailuresAction(jobId).then((failures) => {
        setJobFailures(failures);
      });
    }
  }, [step, jobId]);

  // GET polling uses a separate HTTP request, not the client Server Action queue.
  React.useEffect(() => {
    if (step !== 7 || !jobId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeController: AbortController | undefined;
    async function poll() {
      const controller = new AbortController();
      activeController = controller;
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch(`/admin/produtos/atualizacao-inteligente/progress?jobId=${encodeURIComponent(jobId!)}`, {
          cache: 'no-store', signal: controller.signal,
        });
        if (!response.ok) throw new Error('Progresso indisponível');
        const progress: OwnedJobProgress = await response.json();
        if (cancelled) return;
        setLiveProgress(progress);
        setProgressObservedAt(progress.observed_at ?? Date.now());
        setProgressConnectionError(false);
        if (['completed', 'partially_completed', 'failed'].includes(progress.status)) return;
      } catch {
        if (cancelled) return;
        setProgressConnectionError(true);
      } finally {
        clearTimeout(timeout);
      }
      if (!cancelled) timer = setTimeout(poll, 2500);
    }
    void poll();
    return () => {
      cancelled = true;
      activeController?.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [step, jobId]);

  React.useEffect(() => {
    if (step !== 7 || isExecuting || !liveProgress ||
        !['completed', 'partially_completed', 'failed'].includes(liveProgress.status)) return;
    setTerminalSummary({ status: liveProgress.status as ProductUpdateTerminalSummary['status'],
      applied: liveProgress.changed_rows, unchanged: liveProgress.unchanged_rows,
      conflicts: liveProgress.conflict_rows, failed: liveProgress.failed_rows });
    setExecStats({ processed: liveProgress.next_row_index, applied: liveProgress.changed_rows,
      skipped: liveProgress.unchanged_rows, failed: liveProgress.failed_rows + liveProgress.conflict_rows });
    if (liveProgress.status === 'completed') {
      setProgressPercent(100);
      setExecutionError(null);
    } else {
      setExecutionError(liveProgress.error_message || 'O servidor concluiu o processamento com falhas.');
    }
    setMaxUnlockedStep(8);
    setStep(8);
  }, [step, isExecuting, liveProgress]);

  const liveTerminal = !!liveProgress && ['completed', 'partially_completed', 'failed'].includes(liveProgress.status);
  const livePercent = liveProgress?.status === 'completed' ? 100 : liveProgress?.expected_rows
    ? Math.min(99, Math.max(progressPercent, Math.floor(100 * liveProgress.next_row_index / liveProgress.expected_rows))) : progressPercent;
  const timing = liveProgress ? getProductUpdateTiming(liveProgress, progressObservedAt) : null;

  const estimate = liveProgress ? estimateProductUpdateProgress({
    status: canEstimateProductUpdate(liveProgress, progressObservedAt) ? liveProgress.status : 'waiting', expectedRows: liveProgress.expected_rows,
    completedRows: liveProgress.next_row_index, startedAt: liveProgress.started_at,
    observedAt: progressObservedAt, connectionError: progressConnectionError,
  }) : null;

  // Only show brands from the complete selected sheet when a brand column exists.
  const brandSummaries = analyzeData?.brandSummaries || [];
  const brandSummary = brandSummaries.find(b => b.column === spreadsheetBrandColumn);
  const detectedBrandsInSpreadsheet = useMemo(() => {
    return Array.from(new Set([...availableBrands.map(b => b.name.trim().toUpperCase()), ...inferredBrands].filter(Boolean))).sort();
  }, [availableBrands, inferredBrands]);

  const multiSources = brandSummary ? brandSummary.brands.map(b => ({ name: b.name, rows: b.rows })) :
    brandSummaries.length ? [] : [{ name: '', rows: analyzeData?.totalRows || 0 }];
  const selectedMultiMappings = multiSources.filter(source => (multiMappings[source.name] || []).length).map(source => ({
    sourceValue: spreadsheetBrandColumn ? source.name : null, destinationBrands: [...multiMappings[source.name]].sort(),
  }));
  const destinationBrandKey = JSON.stringify([...new Set((multiMode ? selectedMultiMappings.reduce<string[]>((all,m) => all.concat(m.destinationBrands), []) : [selectedBrandName]).map(b => b.trim().toUpperCase()).filter(Boolean))].sort());
  const destinationBrands: string[] = JSON.parse(destinationBrandKey);
  const eligibleOwners = eligibleResult?.key === destinationBrandKey && !eligibleResult.error && !eligibleLoading ? eligibleResult.owners : [];
  const eligibilityReady = eligibleResult?.key === destinationBrandKey && !eligibleResult.error && !eligibleLoading;
  const visibleOwners = eligibleOwners.filter(u => `${u.full_name} ${u.email}`.toLowerCase().includes(ownerSearch.trim().toLowerCase()));
  // Re-entering step 5 refreshes the current catalog. Brand changes invalidate
  // selections and previews; a late request cannot replace another brand list.
  React.useEffect(() => {
    setSelectedUsers([]); setEligibleResult(null); setOwnerSearch('');
    setPreviewResult(null); setPreviewSnapshot(null); setMultiPreview(null); setMultiSnapshot(null); setConfirmationInput('');
    setMaxUnlockedStep(current => Math.min(current,5));
  }, [destinationBrandKey]);
  React.useEffect(() => {
    if (step !== 5) return;
    let cancelled = false;
    setEligibleLoading(true); setEligibleResult(null);
    const requested: string[] = JSON.parse(destinationBrandKey);
    if (!requested.length) { setEligibleLoading(false); return; }
    getEligibleProductUpdateUsersAction(requested).then(result => {
      if (cancelled) return;
      setEligibleResult({key:destinationBrandKey,...result});
      setSelectedUsers(ids => retainEligibleCatalogOwners(ids, result.error ? [] : result.owners));
    }).catch(() => {
      if (!cancelled) { setEligibleResult({key:destinationBrandKey,owners:[],error:'Consulta indisponível. Tente novamente.'}); setSelectedUsers([]); }
    }).finally(() => { if (!cancelled) setEligibleLoading(false); });
    return () => { cancelled=true; };
  }, [step, destinationBrandKey, eligibleRefresh]);
  const selectionValid = userFilterMode === 'all' || (eligibilityReady && selectedUsers.length > 0 && retainEligibleCatalogOwners(selectedUsers, eligibleOwners).length === selectedUsers.length);
  function defaultMultiMappings(column: string): Record<string, string[]> {
    const summary = brandSummaries.find(b => b.column === column);
    const mappings: Record<string, string[]> = {};
    for (const b of summary?.brands || []) mappings[b.name] = detectedBrandsInSpreadsheet.includes(b.name) ? [b.name] : [];
    return mappings;
  }
  function changeMultiMode(enabled: boolean) {
    setMultiMode(enabled); setMultiMappings(defaultMultiMappings(spreadsheetBrandColumn));
    setPreviewResult(null); setPreviewSnapshot(null); setMultiPreview(null); setMultiSnapshot(null); setConfirmationInput(''); setMaxUnlockedStep(4);
  }
  async function detectMultiDestination(source: string) {
    if (!file || !spreadsheetColumn || multiDetecting !== null) return;
    setMultiDetecting(source);
    try {
      const fd = new FormData(); fd.append('file', file); fd.append('sheetName', selectedSheet);
      const result = await detectDestinationBrandsAction(fd, spreadsheetColumn, dbField, spreadsheetBrandColumn || undefined, source || undefined);
      if (result.error) { toast.error(result.error); return; }
      setInferredBrands(old => [...new Set([...old, ...result.brands])]);
      setMultiMappings(old => ({ ...old, [source]: result.brands }));
      if (!result.brands.length) toast.warning('Nenhuma marca encontrada. Revise o identificador ou selecione o destino manualmente.');
      else if (result.brands.length > 1) toast.warning('Múltiplas candidatas selecionadas. O preview validará cada referência e bloqueará ambiguidades.');
    } catch { toast.error('Não foi possível identificar as marcas.'); }
    finally { setMultiDetecting(null); }
  }

  // Filter sample details according to user filter options
  const displayedSampleDetails = useMemo(() => {
    if (!previewResult?.sampleDetails) return [];
    let list = previewResult.sampleDetails;
    if (omitUnmatched) {
      list = list.filter(
        (d) => (d.matchedProductsCount || 0) > 0 || (d.affectedUsersCount || 0) > 0
      );
    }
    if (omitNoChanges) {
      list = list.filter((d) => d.proposedChanges && d.proposedChanges.length > 0);
    }
    return list;
  }, [previewResult, omitUnmatched, omitNoChanges]);

  // Handle File Upload & Analysis
  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFile = e.target.files?.[0];
    if (selectedFile) await analyzeFile(selectedFile);
  };

  const analyzeFile = async (selectedFile: File, sheetName?: string) => {

    setPreviewResult(null);
    setPreviewSnapshot(null);
    setMultiMode(false); setMultiMappings({}); setMultiPreview(null); setMultiSnapshot(null);
    setConfirmationInput('');
    setSelectedBrandName('');
    setSpreadsheetBrandColumn('');
    setSourceBrandValue('');
    setInferredBrands([]);
    setMaxUnlockedStep(1);
    setAnalyzeData(null);
    setStep(1);
    setFile(selectedFile);
    setIsAnalyzing(true);
    const fd = new FormData();
    fd.append('file', selectedFile);
    if (sheetName) fd.append('sheetName', sheetName);

    const res = await analyzeSpreadsheetAction(fd);
    setIsAnalyzing(false);

    if (res.error) {
      toast.error(res.error);
      return;
    }

    setAnalyzeData(res);
    setSelectedSheet(res.selectedSheet || res.sheets[0] || '');

    if (res.columns.length > 0) {
      const refCodeCol = res.columns.find((c) => /reference_code|ref_code|referencia|ref|codigo/i.test(c.name))?.name;
      const refIdCol = res.columns.find((c) => /reference_id|ref_id|model_code|modelo/i.test(c.name))?.name;
      const skuCol = res.columns.find((c) => /^sku$/i.test(c.name))?.name;
      const barcodeCol = res.columns.find((c) => /barcode|ean|gtin|codigo_barras/i.test(c.name))?.name;

      if (refCodeCol) {
        setSpreadsheetColumn(refCodeCol);
        setDbField('reference_code');
      } else if (refIdCol) {
        setSpreadsheetColumn(refIdCol);
        setDbField('reference_id');
      } else if (skuCol) {
        setSpreadsheetColumn(skuCol);
        setDbField('sku');
      } else if (barcodeCol) {
        setSpreadsheetColumn(barcodeCol);
        setDbField('barcode');
      } else {
        setSpreadsheetColumn(res.columns[0].name);
        setDbField('reference_code');
      }

      const summaries = res.brandSummaries || [];
      if (summaries.length === 1) {
        const summary = summaries[0];
        setSpreadsheetBrandColumn(summary.column);
        if (summary.brands.length === 1 && summary.missingRows === 0) {
          const label = summary.brands[0].name;
          setSourceBrandValue(label);
          if (availableBrands.some(b => b.name.trim().toUpperCase() === label)) setSelectedBrandName(label);
        }
      }

      // Auto-detect action columns
      const detectedActions: typeof actions = [];
      res.columns.forEach((c) => {
        const colLower = c.name.toLowerCase();
        let targetField = '';
        if (/price|preco|valor/i.test(colLower) && !/custo|promocao|cost|sale/i.test(colLower)) targetField = 'price';
        else if (/is_launch|lancamento/i.test(colLower)) targetField = 'is_launch';
        else if (/is_active|ativo/i.test(colLower)) targetField = 'is_active';
        else if (/reference_id|ref_id|model_code|agrupamento/i.test(colLower)) targetField = 'reference_id';

        if (targetField && !detectedActions.some((a) => a.targetField === targetField)) {
          detectedActions.push({
            targetLayer: 'global',
            targetField,
            operation: 'set',
            valueSource: 'spreadsheet',
            sourceColumn: c.name,
          });
        }
      });

      if (detectedActions.length > 0) {
        setActions(detectedActions);
      }
    }
    advanceToStep(2);
  };

  const detectDestination = async () => {
    if (!file || !spreadsheetColumn || isDetectingBrand) return;
    setIsDetectingBrand(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('sheetName', selectedSheet);
      const res = await detectDestinationBrandsAction(fd, spreadsheetColumn, dbField, spreadsheetBrandColumn, sourceBrandValue);
      if (res.error) { toast.error(res.error); return; }
      setInferredBrands(res.brands);
      if (res.brands.length === 1 && !selectedBrandName) setSelectedBrandName(res.brands[0]);
      else if (res.brands.length !== 1) toast.warning('Confirme a marca de destino: identificação ausente ou ambígua.');
    } finally { setIsDetectingBrand(false); }
  };

  // Build EngineConfiguration
  const getEngineConfig = (): EngineConfiguration => {
    return {
      sheetName: selectedSheet,
      scope: { type: 'PLATFORM_GLOBAL' },
      identifier: {
        spreadsheetColumn,
        dbField,
        normalizations,
      },
      brandScope: {
        mode: 'specific',
        selectedBrandName: selectedBrandName.trim(),
        spreadsheetBrandColumn: spreadsheetBrandColumn || undefined,
        spreadsheetBrandValue: sourceBrandValue || undefined,
      },
      userScope: {
        mode: userFilterMode,
        targetUserIds: userFilterMode === 'specific' ? selectedUsers : undefined,
      },
      actions: actions.map((a) => ({ ...a })),
    };
  };

  const getMultiRequest = () => ({
    config: JSON.stringify({ ...getEngineConfig(), brandScope: { mode: 'specific', selectedBrandName: '', spreadsheetBrandColumn: spreadsheetBrandColumn || undefined } }),
    mappings: selectedMultiMappings,
  });
  const handleMultiPreview = async () => {
    if (!file || !multiBrandEnabled || multiDetecting !== null || isPreviewing) return;
    if ((brandSummaries.length > 0 && !brandSummary) || !selectedMultiMappings.length) { toast.warning('Confirme a coluna e pelo menos uma marca de destino.'); return; }
    if (!selectionValid) { toast.warning('Selecione usuários elegíveis na etapa 5.'); return; }
    setPreviewResult(null); setPreviewSnapshot(null); setMultiPreview(null); setMultiSnapshot(null);
    setConfirmationInput(''); setMaxUnlockedStep(5); setPreviewError(null); setIsPreviewing(true);
    try {
      const fd = new FormData(); fd.append('file', file);
      const request = getMultiRequest();
      const result = await previewMultiBrandAction(fd, request.config, request.mappings);
      if (result.error) { setPreviewError(result.error); toast.error(result.error); return; }
      setMultiPreview(result); setMultiSnapshot({ file, signature: JSON.stringify(request) }); advanceToStep(6);
    } catch (error) { setPreviewError(error instanceof Error ? error.message : 'Falha ao gerar a prévia.'); }
    finally { setIsPreviewing(false); }
  };
  const handleStartMultiExecution = async () => {
    if (!file || !multiPreview?.importId || !multiPreview.fileHash || !multiSnapshot || isExecuting || multiPreview.summary?.ambiguousRows) return;
    if (multiSnapshot.file !== file || multiSnapshot.signature !== JSON.stringify(getMultiRequest())) {
      setMultiPreview(null); setMultiSnapshot(null); setConfirmationInput(''); setMaxUnlockedStep(5); setStep(5);
      toast.warning('Configuração alterada. Gere uma nova prévia.'); return;
    }
    if (confirmationInput.trim().toUpperCase() !== 'ATUALIZAR') { toast.warning('Digite ATUALIZAR para confirmar.'); return; }
    setIsExecuting(true); setPreviewError(null);
    try {
      const result = await createMultiBrandJobsAction(multiPreview.importId, multiPreview.fileHash, confirmationInput);
      if (result.error || !result.importId) { setPreviewError(result.error || 'Aprovação não confirmada.'); return; }
      if (result.warning) toast.warning(result.warning);
      window.location.assign(`/admin/produtos/atualizacao-inteligente/monitor/grupo?importId=${encodeURIComponent(result.importId)}`);
    } catch { setPreviewError('A resposta do servidor não foi confirmada. Consulte o monitor antes de repetir.'); }
    finally { setIsExecuting(false); }
  };

  // Run Preview
  const handleRunPreview = async () => {
    if (!file || isDetectingBrand) return;

    if (!spreadsheetColumn) {
      toast.warning('Por favor, selecione a coluna da planilha usada para identificar o produto.');
      return;
    }

    if (multiMode) { await handleMultiPreview(); return; }

    if (brandSummaries.length && !brandSummary) {
      toast.warning('Confirme a coluna de marca da planilha.');
      return;
    }
    if (!selectedBrandName.trim() || (brandSummary && !sourceBrandValue)) {
      toast.warning('Confirme a identificação de origem e a marca de destino.');
      return;
    }
    if (!selectionValid) {
      toast.warning('Selecione usuários elegíveis na etapa 5.');
      return;
    }
    setPreviewResult(null);
    setPreviewSnapshot(null);
    setConfirmationInput('');
    setMaxUnlockedStep(5);
    setPreviewError(null);
    setIsPreviewing(true);
    try {
    const fd = new FormData();
    fd.append('file', file);

    const configStr = JSON.stringify(getEngineConfig());
    const res = await previewEngineAction(fd, configStr);
    if (res.error) {
      setPreviewError(res.error);
      toast.error(res.error);
      return;
    }

    setPreviewSnapshot({ file, config: configStr });
    setPreviewResult(res);
    advanceToStep(6);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Falha ao gerar a prévia.';
      setPreviewError(message);
      toast.error(message);
    } finally {
      setIsPreviewing(false);
    }
  };

  // Run Batch Execution
  const handleStartExecution = async () => {
    if (!file || !previewResult || !previewSnapshot || isExecuting) return;
    if (!previewResult.matchedProducts || !previewResult.changedProducts) {
      toast.warning('Não existem produtos com alterações elegíveis.');
      return;
    }
    if (previewSnapshot.file !== file || previewSnapshot.config !== JSON.stringify(getEngineConfig())) {
      setPreviewResult(null);
      setPreviewSnapshot(null);
      setConfirmationInput('');
      setMaxUnlockedStep(5);
      setStep(5);
      toast.warning('Configuração alterada. Gere um novo preview antes de executar.');
      return;
    }
    if (previewResult.criticalConfirmationRequired && confirmationInput.trim().toUpperCase() !== 'ATUALIZAR') {
      toast.warning('Por favor, digite ATUALIZAR para confirmar a execução.');
      return;
    }

    setJobId(null);
    setLiveProgress(null);
    setTerminalSummary(null);
    setProgressObservedAt(null);
    setProgressConnectionError(false);
    setProgressPercent(0);
    setExecStats({ processed: 0, applied: 0, skipped: 0, failed: 0 });
    setRollbackResult(null);
    setJobFailures([]);
    setShowFailureDetails(false);
    setExecutionError(null);
    setExecutionMessage('Criando novo processamento...');
    advanceToStep(7);
    setIsExecuting(true);
    try {

    const configStr = previewSnapshot.config;
    const metrics = {
      matchedProducts: previewResult.matchedProducts || 0,
      affectedOrganizations: previewResult.affectedOrganizations || 0,
      changedProducts: previewResult.changedProducts || 0,
      noChangeProducts: previewResult.noChangeProducts || 0,
      notFoundRows: previewResult.notFoundRows || 0,
      invalidRows: previewResult.invalidRows || 0,
    };

    const createRes = await createJobAction(
      file.name,
      selectedSheet,
      previewResult.totalRows,
      configStr,
      previewResult.fileHash,
      metrics,
      previewResult.planId,
      confirmationInput
    );

    if (createRes.error || !createRes.jobId) {
      const message = createRes.error || 'Erro ao criar o job de atualização.';
      toast.error(message);
      setExecutionError(message);
      return;
    }

    const currentJobId = createRes.jobId;
    setJobId(currentJobId);
    if (createRes.background) {
      if (createRes.dispatchWarning) toast.warning(createRes.dispatchWarning);
      window.location.assign(`/admin/produtos/atualizacao-inteligente/monitor?jobId=${encodeURIComponent(currentJobId)}`);
      return;
    }

    const chunkSize = 200;
    const targetTotalRows = previewResult.eligibleRows ?? previewResult.totalRows;
    let totalProcessed = 0;
    let totalApplied = 0;
    let totalSkipped = 0;
    let totalFailed = 0;
    let executionCompleted = false;

    for (let rowIndex = 0; rowIndex < targetTotalRows; rowIndex += chunkSize) {
      const fd = new FormData();
      if (!previewResult.planId) fd.append('file', file);

      setExecutionMessage(`Processando linhas ${rowIndex + 1}–${Math.min(rowIndex + chunkSize, targetTotalRows)} de ${targetTotalRows} (lote ${Math.floor(rowIndex / chunkSize) + 1}/${Math.ceil(targetTotalRows / chunkSize)}).`);
      const chunkRes = await processBatchChunkAction(currentJobId, rowIndex, chunkSize, fd);
      totalProcessed += chunkRes.processed;
      totalApplied += chunkRes.applied;
      totalSkipped += chunkRes.skipped;
      totalFailed += chunkRes.failed;

      setExecStats({ processed: totalProcessed, applied: totalApplied, skipped: totalSkipped, failed: totalFailed });
      setProgressPercent(Math.min(99, Math.floor((totalProcessed / Math.max(1, targetTotalRows)) * 100)));
      if (chunkRes.terminal) {
        const terminal = chunkRes.terminal;
        setTerminalSummary(terminal);
        setExecStats({ processed: totalProcessed, applied: terminal.applied,
          skipped: terminal.unchanged, failed: terminal.failed + terminal.conflicts });
        if (terminal.status === 'completed') {
          setProgressPercent(100);
          setExecutionMessage('Processamento finalizado pelo servidor.');
        } else {
          setExecutionError(chunkRes.error || 'O servidor concluiu o processamento com falhas.');
        }
        advanceToStep(8);
        return;
      }
      if (chunkRes.error) {
        setExecutionError(chunkRes.error);
        toast.error(`Erro no lote ${rowIndex}: ${chunkRes.error}`);
        return;
      }
      if (chunkRes.isCompleted) {
        executionCompleted = true;
        break;
      }
    }

    if (!executionCompleted) {
      setExecutionError('Conclusão não confirmada pelo servidor. Consulte o histórico antes de repetir.');
      return;
    }
    setProgressPercent(100);
    setExecutionMessage('Processamento finalizado pelo servidor.');
    advanceToStep(8);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Falha de comunicação com o servidor.';
      setExecutionError(message);
      toast.error(message);
    } finally {
      setIsExecuting(false);
    }
  };

  // Rollback Job
  const handleRollback = async () => {
    if (!jobId) return;
    if (!confirm('Deseja realmente desfazer todas as alterações efetuadas por esta atualização?')) return;

    setIsRollingBack(true);
    const res = await rollbackJobAction(jobId);
    setIsRollingBack(false);
    setRollbackResult(res);
  };

  return (
    <div className="space-y-6">
      <div className="flex justify-end">
        <a href="/admin/produtos/atualizacao-inteligente/monitor" target="_blank" rel="noopener noreferrer" className="text-sm font-medium text-indigo-600 dark:text-indigo-400 underline">Acompanhar meus processamentos</a>
      </div>
      {/* STEPPER HEADER */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm flex flex-col md:flex-row items-stretch md:items-center justify-between gap-4">
        <div className="flex items-center gap-1.5 overflow-x-auto text-xs font-semibold scrollbar-none py-1">
          {[
            { id: 1, name: '1. Arquivo' },
            { id: 2, name: '2. Identificação' },
            { id: 3, name: '3. Campos a Atualizar' },
            { id: 4, name: '4. Marca' },
            { id: 5, name: '5. Usuários' },
            { id: 6, name: '6. Preview' },
            { id: 7, name: '7. Execução' },
            { id: 8, name: '8. Resultado' },
          ].map((s) => {
            const isCurrent = step === s.id;
            const isCompletedStep = s.id < step;
            const isUnlocked = s.id <= maxUnlockedStep;

            return (
              <button
                key={s.id}
                type="button"
                onClick={() => handleStepClick(s.id)}
                disabled={isExecuting || !isUnlocked}
                className={`px-3 py-1.5 rounded-full transition-all whitespace-nowrap text-xs font-bold ${
                  isCurrent
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : isCompletedStep
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                    : isUnlocked
                    ? 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 cursor-pointer'
                    : 'cursor-not-allowed bg-slate-100 text-slate-400 opacity-50 dark:bg-slate-900'
                }`}
              >
                {s.name}
              </button>
            );
          })}
        </div>

        <button
          onClick={() => setShowManualModal(true)}
          className="flex items-center justify-center gap-2 bg-indigo-50 dark:bg-indigo-950/60 hover:bg-indigo-100 text-indigo-600 dark:text-indigo-400 font-semibold px-4 py-2 rounded-xl text-xs transition-colors border border-indigo-200 dark:border-indigo-800 shrink-0"
        >
          <HelpCircle size={16} /> Guia do Fluxo
        </button>
      </div>

      {/* STEP 1: ARQUIVO */}
      {step === 1 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-8 text-center space-y-6 shadow-sm">
          <div className="mx-auto w-16 h-16 bg-indigo-50 dark:bg-indigo-950 text-indigo-600 rounded-full flex items-center justify-center">
            <FileSpreadsheet size={32} />
          </div>
          <div>
            <h3 className="text-xl font-bold text-slate-900 dark:text-white">Etapa 1: Importar Planilha Excel</h3>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
              Selecione o arquivo (.xlsx ou .xls) com as atualizações de catálogo.
            </p>
          </div>

          {isAnalyzing ? (
            <div className="space-y-4 max-w-md mx-auto pt-2">
              <div className="flex items-center justify-between text-xs font-semibold text-indigo-600 dark:text-indigo-400">
                <span className="flex items-center gap-1.5">
                  <RefreshCw size={14} className="animate-spin" /> Lendo colunas e abas da planilha...
                </span>
              </div>
              <div className="w-full bg-slate-100 dark:bg-slate-800 h-2.5 rounded-full overflow-hidden">
                <div className="bg-indigo-600 h-full rounded-full animate-pulse w-full"></div>
              </div>
            </div>
          ) : (
            <label className="inline-flex items-center gap-2 bg-indigo-600 hover:bg-indigo-700 text-white font-medium px-6 py-3 rounded-xl cursor-pointer transition-colors shadow-sm text-sm">
              <Upload size={18} />
              Escolher Arquivo
              <input type="file" accept=".xlsx, .xls" className="hidden" onChange={handleFileChange} disabled={isAnalyzing} />
            </label>
          )}
        </div>
      )}

      {/* STEP 2: IDENTIFICAÇÃO DO PRODUTO */}
      {step === 2 && analyzeData && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-6 shadow-sm">
          <div className="pb-4 border-b border-slate-100 dark:border-slate-800 flex justify-between items-center">
            <div>
              <h3 className="text-lg font-bold text-slate-900 dark:text-white">Etapa 2: Identificação do Produto</h3>
              <p className="text-xs text-slate-500">Escolha exatamente qual coluna da planilha corresponde a qual campo do banco de dados.</p>
            </div>
            {analyzeData.sheets.length > 1 && (
              <select
                value={selectedSheet}
                onChange={(e) => { if (file) void analyzeFile(file, e.target.value); }}
                className="text-xs border rounded-lg p-2 dark:bg-slate-800 dark:border-slate-700"
              >
                {analyzeData.sheets.map((s) => (
                  <option key={s} value={s}>Aba: {s}</option>
                ))}
              </select>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 bg-slate-50 dark:bg-slate-800/50 p-4 rounded-xl border border-slate-200 dark:border-slate-800">
            {/* Spreadsheet Column Choice */}
            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block">
                1. Coluna da Planilha:
              </label>
              <select
                value={spreadsheetColumn}
                onChange={(e) => setSpreadsheetColumn(e.target.value)}
                className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-xl p-3 bg-white dark:bg-slate-800 font-medium"
              >
                <option value="">Selecione a coluna...</option>
                {analyzeData.columns.map((c) => (
                  <option key={c.name} value={c.name}>
                    [ {c.name} ] ({c.inferredType})
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-slate-400">Coluna que contém a referência ou código único na planilha.</p>
            </div>

            {/* Products DB Field Choice */}
            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block">
                2. Buscar na Tabela products em:
              </label>
              <select
                value={dbField}
                onChange={(e) => setDbField(e.target.value as any)}
                className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-xl p-3 bg-white dark:bg-slate-800 font-medium"
              >
                <option value="reference_code">reference_code (Código da Referência, ex: HER 0404/G ZI9)</option>
                <option value="reference_id">reference_id (ID da Referência / Modelo)</option>
                <option value="sku">sku (SKU individual)</option>
                <option value="barcode">barcode (Código de Barras / EAN)</option>
              </select>
              <p className="text-[11px] text-slate-400">O matching buscará rigorosamente neste campo do banco sem substituições automáticas.</p>
            </div>
          </div>

          {/* Normalization Options */}
          <div className="space-y-3 pt-2">
            <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300 uppercase">Regras de Normalização (Aplicadas Igualmente nos Dois Lados)</h4>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
              <label className="flex items-center gap-2 p-3 border rounded-xl cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">
                <input
                  type="checkbox"
                  checked={normalizations.includes('trim') && normalizations.includes('uppercase')}
                  disabled
                  readOnly
                />
                <span className="font-semibold">Padronização Simples (Trim + Maiúsculas - Recomendado)</span>
              </label>

              <label className="flex items-center gap-2 p-3 border rounded-xl cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">
                <input
                  type="checkbox"
                  checked={normalizations.includes('alphanumeric_only')}
                  onChange={(e) => {
                    if (e.target.checked) setNormalizations(['trim', 'uppercase', 'alphanumeric_only']);
                    else setNormalizations(['trim', 'uppercase']);
                  }}
                />
                <span>Limpeza Alfanumérica (Ignorar espaços, barras e caracteres especiais)</span>
              </label>
            </div>
          </div>

          <div className="flex justify-between pt-4 border-t border-slate-100 dark:border-slate-800">
            <button onClick={() => setStep(1)} className="px-4 py-2 text-slate-600 text-sm hover:underline font-medium">
              Voltar
            </button>
            <button
              onClick={() => {
                if (!spreadsheetColumn) {
                  toast.warning('Selecione a coluna da planilha antes de avançar.');
                  return;
                }
                advanceToStep(3);
              }}
              className="bg-indigo-600 hover:bg-indigo-700 text-white font-medium px-5 py-2.5 rounded-xl text-sm flex items-center gap-2"
            >
              Avançar para Campos a Atualizar <ArrowRight size={16} />
            </button>
          </div>
        </div>
      )}

      {/* STEP 3: CAMPOS A ATUALIZAR */}
      {step === 3 && analyzeData && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-6 shadow-sm">
          <div className="pb-4 border-b border-slate-100 dark:border-slate-800 flex justify-between items-center">
            <div>
              <h3 className="text-lg font-bold text-slate-900 dark:text-white">Etapa 3: Campos a Atualizar</h3>
              <p className="text-xs text-slate-500">Defina uma ou mais ações de atualização nos produtos localizados.</p>
            </div>
            <button
              type="button"
              onClick={() =>
                setActions([
                  ...actions,
                  { targetLayer: 'global', targetField: 'is_active', operation: 'set', valueSource: 'fixed', fixedValue: true },
                ])
              }
              className="flex items-center gap-1.5 text-xs font-bold text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/60 px-3 py-1.5 rounded-lg border border-indigo-200 dark:border-indigo-800"
            >
              <Plus size={14} /> Adicionar Ação
            </button>
          </div>

          <div className="space-y-4">
            {actions.map((act, idx) => (
              <div key={idx} className="p-4 border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50/50 dark:bg-slate-800/40 space-y-3">
                <div className="flex justify-between items-center">
                  <span className="text-xs font-bold text-indigo-600 dark:text-indigo-400">Ação #{idx + 1}</span>
                  {actions.length > 1 && (
                    <button
                      onClick={() => setActions(actions.filter((_, i) => i !== idx))}
                      className="text-rose-500 hover:text-rose-700 text-xs font-bold flex items-center gap-1"
                    >
                      <Trash2 size={14} /> Remover
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div>
                    <label className="text-xs font-medium text-slate-500 block mb-1">Campo products</label>
                    <select
                      value={act.targetField}
                      onChange={(e) => {
                        const newKey = e.target.value;
                        const def = getFieldDefinition(act.targetLayer, newKey);
                        const newA = [...actions];
                        newA[idx].targetField = newKey;
                        if (def?.type === 'boolean' && (newA[idx].fixedValue === undefined || newA[idx].fixedValue === '')) {
                          newA[idx].fixedValue = true;
                        }
                        setActions(newA);
                      }}
                      className="w-full text-sm border rounded-xl p-2.5 dark:bg-slate-800 dark:border-slate-700"
                    >
                      {Object.entries(UPDATE_FIELD_REGISTRY.global).map(([key, def]) => (
                        <option key={key} value={key}>
                          {def.label} ({def.column})
                        </option>
                      ))}
                    </select>
                  </div>

                    <div>
                      <label className="text-xs font-medium text-slate-500 block mb-1">Operação</label>
                      <select
                        value={act.operation}
                        onChange={(e) => {
                          const newA = [...actions];
                          newA[idx].operation = e.target.value as any;
                          setActions(newA);
                        }}
                        className="w-full text-sm border rounded-xl p-2.5 dark:bg-slate-800 dark:border-slate-700"
                      >
                        <option value="set">Definir Valor (set)</option>
                        <option value="derive_base_reference">Derivar Modelo Base (Remover Cor de reference_code)</option>
                        <option value="clear">Limpar Campo (NULL)</option>
                        <option value="add">Somar (add)</option>
                        <option value="subtract">Subtrair (subtract)</option>
                        <option value="multiply">Multiplicar (multiply)</option>
                        <option value="percentage_increase">Aumentar Percentual (%)</option>
                        <option value="percentage_decrease">Reduzir Percentual (%)</option>
                      </select>
                    </div>

                    <div>
                      <label className="text-xs font-medium text-slate-500 block mb-1">Origem do Valor</label>
                      <select
                        value={act.valueSource}
                        onChange={(e) => {
                          const newSource = e.target.value as 'spreadsheet' | 'fixed' | 'auto_derive';
                          const def = getFieldDefinition(act.targetLayer, act.targetField);
                          const newA = [...actions];
                          newA[idx].valueSource = newSource;
                          if (newSource === 'fixed' && def?.type === 'boolean' && (newA[idx].fixedValue === undefined || newA[idx].fixedValue === '')) {
                            newA[idx].fixedValue = true;
                          }
                          setActions(newA);
                        }}
                        className="w-full text-sm border rounded-xl p-2.5 dark:bg-slate-800 dark:border-slate-700"
                      >
                        <option value="spreadsheet">Coluna da Planilha</option>
                        <option value="fixed">Valor Fixo</option>
                        <option value="auto_derive">Gerar Automático (Derivar Modelo Base sem Cor)</option>
                      </select>
                    </div>
                  </div>

                  {(act.targetField === 'reference_id' || act.operation === 'derive_base_reference' || act.valueSource === 'auto_derive') && (
                    <div className="p-2.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 text-xs text-indigo-700 dark:text-indigo-300 flex items-center gap-2">
                      <Sparkles size={14} className="shrink-0 text-indigo-500" />
                      <span>
                        <strong>Recalcular Agrupamento:</strong> O sistema irá derivar a referência base (ex: <code>BOSS 1983/S 4C3</code> &rarr; <code>BOSS 1983/S</code>) garantindo que todas as variações de cor fiquem agrupadas sob o mesmo modelo.
                      </span>
                    </div>
                  )}

                {act.valueSource === 'spreadsheet' ? (
                  <div>
                    <label className="text-xs font-medium text-slate-500 block mb-1">Coluna Origem na Planilha</label>
                    <select
                      value={act.sourceColumn || ''}
                      onChange={(e) => {
                        const newA = [...actions];
                        newA[idx].sourceColumn = e.target.value;
                        setActions(newA);
                      }}
                      className="w-full text-sm border rounded-xl p-2.5 dark:bg-slate-800 dark:border-slate-700 font-medium"
                    >
                      <option value="">Selecione a coluna...</option>
                      {analyzeData.columns.map((c) => (
                        <option key={c.name} value={c.name}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div>
                    <label className="text-xs font-medium text-slate-500 block mb-1">Valor Fixo</label>
                    {getFieldDefinition(act.targetLayer, act.targetField)?.type === 'boolean' ? (
                      <select
                        value={String(act.fixedValue ?? 'true')}
                        onChange={(e) => {
                          const newA = [...actions];
                          newA[idx].fixedValue = e.target.value === 'true';
                          setActions(newA);
                        }}
                        className="w-full text-sm border border-indigo-200 dark:border-indigo-800 rounded-xl p-2.5 bg-indigo-50/50 dark:bg-indigo-950/40 font-bold text-indigo-700 dark:text-indigo-300"
                      >
                        <option value="true">Sim (true - Ativar Lançamento / Ativo)</option>
                        <option value="false">Não (false - Remover Lançamento / Inativo)</option>
                      </select>
                    ) : (
                      <input
                        type="text"
                        placeholder="Ex: 990.00"
                        value={act.fixedValue ?? ''}
                        onChange={(e) => {
                          const newA = [...actions];
                          newA[idx].fixedValue = e.target.value;
                          setActions(newA);
                        }}
                        className="w-full text-sm border rounded-xl p-2.5 dark:bg-slate-800 dark:border-slate-700"
                      />
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="flex justify-between pt-4 border-t border-slate-100 dark:border-slate-800">
            <button onClick={() => setStep(2)} className="px-4 py-2 text-slate-600 text-sm hover:underline font-medium">
              Voltar
            </button>
            <button onClick={() => { advanceToStep(4); if (!selectedBrandName && (!multiBrandEnabled || brandSummary?.brands.length === 1)) void detectDestination(); }} className="bg-indigo-600 hover:bg-indigo-700 text-white font-medium px-5 py-2.5 rounded-xl text-sm flex items-center gap-2">
              Avançar para Marca <ArrowRight size={16} />
            </button>
          </div>
        </div>
      )}

      {/* STEP 4: MARCA */}
      {step === 4 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-6 shadow-sm">
          <div className="pb-4 border-b border-slate-100 dark:border-slate-800">
            <h3 className="text-lg font-bold text-slate-900 dark:text-white">Etapa 4: Marca (Filtro de Universo da Planilha)</h3>
            <p className="text-xs text-slate-500">A marca é usada para filtrar as linhas da planilha que serão processadas antes do Preview.</p>
          </div>

          {multiBrandEnabled && <label className="flex items-center gap-2 text-sm font-semibold"><input type="checkbox" checked={multiMode} disabled={isDetectingBrand || multiDetecting !== null} onChange={e => changeMultiMode(e.target.checked)} /> Processar várias marcas da mesma planilha</label>}
          {multiMode ? <div className="space-y-4">
            <p className="text-sm text-slate-500">Vincule os rótulos do fornecedor às marcas reais cadastradas. Um rótulo pode ter várias marcas candidatas; cada referência será atribuída a apenas uma. Rótulos sem seleção ficam fora da importação.</p>
            {brandSummaries.length > 0 && <label className="block text-sm">Coluna de marca
              <select className="block w-full border rounded p-2 dark:bg-slate-800" value={spreadsheetBrandColumn} disabled={multiDetecting !== null} onChange={e => { setSpreadsheetBrandColumn(e.target.value); setMultiMappings(defaultMultiMappings(e.target.value)); }}>
                <option value="">Selecione a coluna</option>{brandSummaries.map(c => <option key={c.column} value={c.column}>{c.column}</option>)}
              </select>
            </label>}
            {brandSummary && <p className="text-xs text-slate-500">{brandSummary.missingRows} linhas sem marca serão destacadas e excluídas.</p>}
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={multiDetecting !== null} className="rounded border px-3 py-2 text-xs" onClick={() => setMultiMappings(defaultMultiMappings(spreadsheetBrandColumn))}>Selecionar correspondências de nome</button>
              <button type="button" disabled={multiDetecting !== null} className="rounded border px-3 py-2 text-xs" onClick={() => setMultiMappings({})}>Limpar seleção</button>
            </div>
            {multiSources.map(source => <div key={source.name} className="rounded-xl border p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2"><strong className="text-sm">{source.name || 'Sem coluna de marca'} · {source.rows} linhas</strong>
                <button type="button" disabled={multiDetecting !== null} className="text-xs text-indigo-600 underline" onClick={() => void detectMultiDestination(source.name)}>{multiDetecting === source.name ? 'Identificando…' : 'Identificar marcas pelas referências'}</button>
              </div>
              <label className="block text-xs">Marcas de destino ({(multiMappings[source.name] || []).length} selecionadas)
                <select multiple size={Math.min(6, Math.max(2, detectedBrandsInSpreadsheet.length))} disabled={multiDetecting !== null} className="block w-full border rounded p-2 dark:bg-slate-800" value={multiMappings[source.name] || []}
                  onChange={e => { const choices = Array.from(e.currentTarget.selectedOptions).map(o => o.value); setMultiMappings(old => ({ ...old, [source.name]: choices })); }}>
                  {detectedBrandsInSpreadsheet.map(brand => <option key={brand} value={brand}>{brand}</option>)}
                </select>
              </label>
              <p className="text-xs text-slate-500">Ctrl/⌘ permite selecionar várias opções no desktop. Sem seleção, o rótulo não será processado.</p>
              {(multiMappings[source.name] || []).length > 0 && <p className="text-xs font-medium">{multiMappings[source.name].join(', ')}</p>}
            </div>)}
            <p className="text-sm font-semibold">{selectedMultiMappings.length} rótulo(s) selecionado(s) · {new Set(selectedMultiMappings.reduce<string[]>((brands,m) => brands.concat(m.destinationBrands), [])).size} marca(s) de destino</p>
          </div> : (
          <div className="space-y-4">
            <div className="p-4 border rounded-xl">
              <div className="w-full">
                <span className="block font-bold text-sm text-slate-900 dark:text-white">Confirme a marca de destino cadastrada</span>
                {brandSummary && <p className="text-xs text-slate-500 mt-1">{brandSummary.brands.length} marca(s) na aba inteira; {brandSummary.missingRows} linha(s) sem marca (não serão processadas).</p>}
                {brandSummaries.length === 0 && <p className="text-xs text-amber-700 mt-1">Nenhuma coluna de marca reconhecida. Confirme manualmente a marca; todas as linhas serão consideradas para ela.</p>}
                <span className="block text-xs text-slate-500">A identificação de origem pode ser diferente da marca cadastrada.</span>
                {brandSummary && <label className="block text-xs mt-3">Identificação de origem na planilha
                  <select className="block w-full border rounded p-2" value={sourceBrandValue} onChange={e => { setSourceBrandValue(e.target.value); setSelectedBrandName(''); }}>
                    <option value="">Selecione a identificação de origem</option>
                    {brandSummary.brands.map(b => <option key={b.name} value={b.name}>{b.name} ({b.rows} linhas)</option>)}
                  </select>
                </label>}
                <button type="button" disabled={isDetectingBrand} onClick={() => void detectDestination()} className="text-xs underline mt-2">{isDetectingBrand ? 'Buscando marcas...' : 'Identificar marca pelas referências'}</button>

                  <div className="mt-3 space-y-3">
                    <select
                      value={selectedBrandName}
                      onChange={(e) => setSelectedBrandName(e.target.value)}
                      className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-xl p-2.5 bg-white dark:bg-slate-800 font-medium"
                    >
                      <option value="">Selecione a marca...</option>
                      {detectedBrandsInSpreadsheet.map((bName) => (
                        <option key={bName} value={bName}>
                          {bName}
                        </option>
                      ))}
                    </select>

                    {analyzeData && (
                      <div className="text-xs text-slate-500">
                        <span>Coluna de marca na planilha: </span>
                        <select
                          value={spreadsheetBrandColumn}
                          onChange={(e) => {
                             const column = e.target.value;
                             const summary = brandSummaries.find(b => b.column === column);
                             setSpreadsheetBrandColumn(column);
                             const label = summary?.brands.length === 1 && summary.missingRows === 0 ? summary.brands[0].name : '';
                             setSourceBrandValue(label);
                             setSelectedBrandName(availableBrands.some(b => b.name.trim().toUpperCase() === label) ? label : '');
                           }}
                          className="border rounded p-1 dark:bg-slate-800 text-xs ml-1"
                        >
                          <option value="">{brandSummaries.length ? 'Selecione a coluna' : 'Sem coluna reconhecida'}</option>
                          {brandSummaries.map((c) => (
                            <option key={c.column} value={c.column}>{c.column}</option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
              </div>
            </div>
          </div>
          )}
          <div className="flex justify-between pt-4 border-t border-slate-100 dark:border-slate-800">
            <button onClick={() => setStep(3)} className="px-4 py-2 text-slate-600 text-sm hover:underline font-medium">
              Voltar
            </button>
            <button
              onClick={() => {
                if (multiMode) {
                  if (multiDetecting !== null || (brandSummaries.length > 0 && !brandSummary) || !selectedMultiMappings.length) { toast.warning('Confirme os mapeamentos de marca.'); return; }
                  advanceToStep(5); return;
                }
                if (isDetectingBrand || (brandSummaries.length > 0 && (!brandSummary || !sourceBrandValue)) || !selectedBrandName.trim()) {
                  toast.warning('Selecione uma marca específica.');
                  return;
                }
                advanceToStep(5);
              }}
              className="bg-indigo-600 hover:bg-indigo-700 text-white font-medium px-5 py-2.5 rounded-xl text-sm flex items-center gap-2"
            >
              Avançar para Usuários <ArrowRight size={16} />
            </button>
          </div>
        </div>
      )}

      {/* STEP 5: USUÁRIOS */}
      {step === 5 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-6 shadow-sm">
          <div className="pb-4 border-b border-slate-100 dark:border-slate-800">
            <h3 className="text-lg font-bold text-slate-900 dark:text-white">Etapa 5: Usuários (Filtro de Destino dos Produtos)</h3>
            <p className="text-xs text-slate-500">Defina quais contas/usuários proprietários dos produtos serão afetados pela atualização.</p>
          </div>

          <fieldset disabled={isPreviewing} className="space-y-4">
            <div className="rounded-xl border p-3 space-y-2 text-sm">
              <p className="font-semibold">Destino: {destinationBrands.join(' · ') || 'Nenhuma marca'}</p>
              {eligibleLoading && <p role="status" className="text-slate-500">Consultando catálogos elegíveis…</p>}
              {eligibleResult?.key === destinationBrandKey && eligibleResult.error && <p role="alert" className="text-rose-600">{eligibleResult.error}</p>}
              {eligibilityReady && <p>{eligibleOwners.length} conta(s) elegível(is) · {eligibleOwners.reduce((n,u) => n+u.totalProducts,0).toLocaleString('pt-BR')} produtos vinculados (ativos e inativos).</p>}
              {eligibilityReady && !eligibleOwners.length && <p className="text-amber-700">Nenhum proprietário com essas marcas. O escopo global ainda pode conter produtos sem proprietário.</p>}
              <button type="button" disabled={eligibleLoading} onClick={() => {setEligibleResult(null); setEligibleRefresh(n => n+1);}} className="text-indigo-600 underline disabled:opacity-50">Atualizar lista de catálogos</button>
              <p className="text-xs text-slate-500">A contagem indica produtos vinculados, não alterações previstas na planilha.</p>
            </div>
            <label className="flex items-start gap-3 p-4 border rounded-xl cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">
              <input type="radio" name="userFilterMode" value="all" checked={userFilterMode === 'all'} onChange={() => {setUserFilterMode('all'); setSelectedUsers([]);}} className="mt-1 text-indigo-600" />
              <span><span className="block font-bold text-sm">Todos os catálogos das marcas selecionadas</span><span className="block text-xs text-slate-500">Preserva o escopo global existente, inclusive produtos sem proprietário, quando aplicável.</span></span>
            </label>
            <div className="border rounded-xl p-4 space-y-3">
              <label className="flex items-start gap-3 cursor-pointer">
                <input type="radio" name="userFilterMode" value="specific" checked={userFilterMode === 'specific'} onChange={() => setUserFilterMode('specific')} className="mt-1 text-indigo-600" />
                <span><span className="block font-bold text-sm">Selecionar representantes / contas específicas</span><span className="block text-xs text-slate-500">Somente proprietários de produtos de pelo menos uma marca selecionada.</span></span>
              </label>
              {userFilterMode === 'specific' && <div className="space-y-3">
                <input aria-label="Buscar representante" placeholder="Buscar por nome ou e-mail" value={ownerSearch} onChange={e => setOwnerSearch(e.target.value)} className="w-full rounded-lg border bg-transparent p-2 text-sm" />
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <button type="button" disabled={!eligibilityReady || !eligibleOwners.length} onClick={() => setSelectedUsers(eligibleOwners.map(u=>u.id))} className="text-indigo-600 underline disabled:opacity-50">Selecionar todos os elegíveis</button>
                  <button type="button" onClick={() => setSelectedUsers([])} className="text-indigo-600 underline">Limpar seleção</button>
                  <span>{selectedUsers.length} selecionado(s) · {eligibleOwners.filter(u=>selectedUsers.includes(u.id)).reduce((n,u)=>n+u.totalProducts,0).toLocaleString('pt-BR')} produtos vinculados</span>
                </div>
                <div className="max-h-64 overflow-y-auto border rounded-xl p-2 space-y-1">
                  {visibleOwners.map(u => <label key={u.id} className="flex items-start gap-2 text-sm cursor-pointer rounded p-2 hover:bg-slate-50 dark:hover:bg-slate-700">
                    <input type="checkbox" checked={selectedUsers.includes(u.id)} onChange={e => {const checked = e.target.checked; setSelectedUsers(ids => checked ? [...new Set([...ids,u.id])] : ids.filter(id=>id!==u.id));}} className="mt-1" />
                    <span><span className="block font-medium">{u.full_name || u.email || u.id}</span>{u.full_name && u.email && <span className="block text-xs text-slate-500">{u.email}</span>}<span className="block text-xs text-slate-500">{u.brands.map(b=>`${b.brand}: ${b.count.toLocaleString('pt-BR')}`).join(' · ')}</span></span>
                  </label>)}
                  {eligibilityReady && !visibleOwners.length && <p className="p-2 text-xs text-slate-500">{eligibleOwners.length ? 'Nenhum resultado para a busca.' : 'Nenhum representante elegível.'}</p>}
                </div>
              </div>}
            </div>
          </fieldset>

          {previewError && <div role="alert" className="rounded-xl border border-rose-300 p-3 text-sm text-rose-700 dark:text-rose-300">{previewError}</div>}
          <div className="flex justify-between pt-4 border-t border-slate-100 dark:border-slate-800">
            <button disabled={isPreviewing} onClick={() => setStep(4)} className="px-4 py-2 text-slate-600 text-sm hover:underline font-medium">
              Voltar
            </button>
            <button
              onClick={handleRunPreview}
              disabled={isPreviewing || !selectionValid}
              className="bg-indigo-600 hover:bg-indigo-700 text-white font-medium px-6 py-2.5 rounded-xl text-sm flex items-center gap-2 shadow-sm"
            >
              {isPreviewing ? <RefreshCw size={16} className="animate-spin" /> : 'Gerar Preview'}
            </button>
          </div>
        </div>
      )}

      {/* STEP 6: PREVIEW */}
      {step === 6 && multiMode && multiPreview && (
        <div className="rounded-2xl border bg-white dark:bg-slate-900 p-6 space-y-5">
          <h3 className="text-lg font-bold">Etapa 6: Preview consolidado por marca</h3>
          {multiPreview.summary && <div className="grid grid-cols-2 md:grid-cols-3 gap-2 text-sm">
            {[
              ['Linhas da aba', multiPreview.summary.totalRows], ['Linhas atribuídas', multiPreview.summary.eligibleRows],
              ['Sem marca na origem', multiPreview.summary.missingSourceRows], ['Rótulos não selecionados', multiPreview.summary.unselectedRows],
              ['Sem correspondência de marca', multiPreview.summary.unresolvedRows], ['Ambíguas (bloqueantes)', multiPreview.summary.ambiguousRows],
            ].map(([label,value]) => <div key={String(label)} className="border rounded p-3"><p className="text-xs text-slate-500">{label}</p><strong>{value}</strong></div>)}
          </div>}
          <p className="text-sm text-slate-500">Somente operações exibidas nas marcas abaixo serão aprovadas. As linhas excluídas não serão alteradas. Cada marca terá um job e rollback próprios.</p>
          <div className="overflow-x-auto"><table className="w-full text-sm text-left"><thead><tr className="border-b"><th>Marca</th><th>Linhas</th><th>Encontradas</th><th>Produtos a alterar</th><th>Operações</th><th>Não encontradas</th><th>Inválidas</th></tr></thead><tbody>
            {multiPreview.members.map(m => <tr key={m.brand} className="border-b"><td className="py-2 font-medium">{m.brand}</td><td>{m.eligibleRows}</td><td>{m.matchedRows}</td><td>{m.changedProducts}</td><td>{m.changedFields}</td><td>{m.notFoundRows}</td><td>{m.invalidRows}</td></tr>)}
          </tbody></table></div>
          <p className="font-semibold text-sm">Total de operações propostas: {multiPreview.members.reduce((sum,m) => sum + m.changedFields,0)}</p>
          {multiPreview.members.filter(m => m.sampleDetails?.length).map(m => <details key={m.brand} className="rounded border p-3 text-sm"><summary>Exemplos de {m.brand}</summary>
            {m.sampleDetails?.map(d => <div key={d.rowNumber} className="py-2 border-b last:border-0"><strong>Linha {d.rowNumber} — {d.reference || d.lookupKey || 'Identificador ausente'}</strong><p>{d.message || d.status}</p>
              {d.proposedChanges.slice(0,5).map((c,i) => <p key={i} className="text-xs">{c.targetField}: {JSON.stringify(c.oldValue)} → {JSON.stringify(c.newValue)}</p>)}
            </div>)}
          </details>)}
          {!!multiPreview.samples?.length && <details className="rounded border p-3 text-sm"><summary>Exemplos de linhas sem atribuição ou ambíguas</summary>
            {multiPreview.samples.map(row => <p key={row.row} className="py-1">Linha {row.row} · {row.key || 'Sem identificador'} · {row.reason === 'ambiguous' ? `Ambígua: ${row.candidates.join(', ')}` : row.reason === 'no_match' ? 'Sem correspondência nas candidatas' : 'Sem marca de origem'}</p>)}
          </details>}
          {!!multiPreview.summary?.ambiguousRows && <p role="alert" className="rounded border border-amber-300 p-3 text-sm text-amber-700">Existem referências correspondentes a mais de uma marca candidata. Volte à etapa de marca ou troque o identificador por SKU/EAN e gere uma nova prévia.</p>}
          {!multiPreview.importId && !multiPreview.summary?.ambiguousRows && <p className="text-sm text-slate-500">Nenhum plano executável foi gerado.</p>}
          {multiPreview.importId && <label className="block text-sm">Confirme todas as operações listadas digitando ATUALIZAR
            <input className="block w-full rounded border p-2 dark:bg-slate-800" value={confirmationInput} onChange={e => setConfirmationInput(e.target.value)} disabled={isExecuting} />
          </label>}
          {previewError && <p role="alert" className="text-sm text-rose-600">{previewError}</p>}
          <div className="flex justify-between gap-3">
            <button type="button" disabled={isExecuting} className="rounded border px-4 py-2 text-sm" onClick={() => setStep(4)}>Revisar marcas</button>
            <button type="button" disabled={isExecuting || !multiPreview.importId || !!multiPreview.summary?.ambiguousRows || confirmationInput.trim().toUpperCase() !== 'ATUALIZAR'} onClick={() => void handleStartMultiExecution()} className="rounded bg-indigo-600 text-white px-4 py-2 text-sm disabled:opacity-50">{isExecuting ? 'Aprovando…' : 'Aprovar e processar em background'}</button>
          </div>
        </div>
      )}
      {step === 6 && !multiMode && previewResult && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-6 shadow-sm">
          <div className="pb-4 border-b border-slate-100 dark:border-slate-800">
            <h3 className="text-lg font-bold text-slate-900 dark:text-white">Etapa 6: Preview da Atualização</h3>
            <p className="text-xs text-slate-500">Simulação completa dos produtos e organizações que serão atualizados.</p>
          </div>

          {/* Stats Cards */}
          <div className="grid grid-cols-2 md:grid-cols-6 gap-3 text-center">
            <div className="p-3 bg-slate-50 dark:bg-slate-800 rounded-xl">
              <div className="text-[10px] text-slate-400 font-bold uppercase">Planilha Elegível</div>
              <div className="text-xl font-bold text-slate-900 dark:text-white">{previewResult.eligibleRows ?? previewResult.totalRows}</div>
            </div>
            <div className="p-3 bg-emerald-50 dark:bg-emerald-950/30 rounded-xl border border-emerald-100 dark:border-emerald-800">
              <div className="text-[10px] text-emerald-600 dark:text-emerald-400 font-bold uppercase">Com Match</div>
              <div className="text-xl font-bold text-emerald-600 dark:text-emerald-400">{previewResult.matchedRows}</div>
            </div>
            <div className="p-3 bg-blue-50 dark:bg-blue-950/30 rounded-xl">
              <div className="text-[10px] text-blue-600 dark:text-blue-400 font-bold uppercase">Produtos No Banco</div>
              <div className="text-xl font-bold text-blue-600 dark:text-blue-400">{previewResult.matchedProducts || 0}</div>
            </div>
            <div className="p-3 bg-indigo-50 dark:bg-indigo-950/30 rounded-xl">
              <div className="text-[10px] text-indigo-600 dark:text-indigo-400 font-bold uppercase">Orgs Afetadas</div>
              <div className="text-xl font-bold text-indigo-600 dark:text-indigo-400">{previewResult.affectedOrganizations || 0}</div>
            </div>
            <div className="p-3 bg-cyan-50 dark:bg-cyan-950/30 rounded-xl">
              <div className="text-[10px] text-cyan-600 dark:text-cyan-400 font-bold uppercase">Com Alterações</div>
              <div className="text-xl font-bold text-cyan-600 dark:text-cyan-400">{previewResult.changedProducts || 0}</div>
            </div>
            <div className="p-3 bg-rose-50 dark:bg-rose-950/30 rounded-xl">
              <div className="text-[10px] text-rose-600 dark:text-rose-400 font-bold uppercase">Não Encontrados</div>
              <div className="text-xl font-bold text-rose-600 dark:text-rose-400">{previewResult.notFoundRows}</div>
            </div>
          </div>

          {previewResult.matchingDiagnostics && (
            <div className="rounded-xl border p-3 text-xs space-y-1">
              <strong>Diagnóstico de correspondência</strong>
              <p>Marca: {previewResult.matchingDiagnostics.brand} | Campo: {previewResult.matchingDiagnostics.dbField} | Usuários: {previewResult.matchingDiagnostics.userMode === 'all' ? 'Todos' : 'Selecionados'}</p>
              <p>Produtos candidatos: {previewResult.matchingDiagnostics.candidates} | Após filtros de segurança: {previewResult.matchingDiagnostics.scopedCandidates} | Chaves encontradas: {previewResult.matchingDiagnostics.uniqueLookupKeys}</p>
            </div>
          )}
          {!!previewResult.repeatedIdentifiers && (
            <div className="rounded-xl border p-3 text-sm">
              <strong>{previewResult.repeatedIdentifiers} identificador(es) repetido(s)</strong> · {previewResult.consolidatedOperations ?? 0} propostas equivalentes consolidadas. Produtos e alterações são contados sem repetição por registro físico.
            </div>
          )}
          {!previewResult.changedProducts && <p className="text-sm text-amber-700">Nenhuma alteração elegível. Revise os filtros e os identificadores antes de gerar outra prévia.</p>}
          {/* Sample Rows Details Table */}
          <div className="space-y-3">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-2">
              <div>
                <h4 className="text-sm font-bold text-slate-700 dark:text-slate-300">Detalhamento da Busca Por Linha (Amostra de Preview)</h4>
                {previewResult.notFoundRows > 0 && omitUnmatched && (
                  <p className="text-[11px] text-slate-400">
                    Omitindo {previewResult.notFoundRows} referência(s) sem resultado (não encontradas no banco de dados).
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-400 cursor-pointer bg-slate-50 dark:bg-slate-800 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 shrink-0">
                  <input
                    type="checkbox"
                    checked={omitNoChanges}
                    onChange={(e) => setOmitNoChanges(e.target.checked)}
                    className="rounded text-indigo-600"
                  />
                  <span>Omitir referências sem alteração (0 mudanças propostas)</span>
                </label>
                <label className="flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-400 cursor-pointer bg-slate-50 dark:bg-slate-800 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 shrink-0">
                  <input
                    type="checkbox"
                    checked={omitUnmatched}
                    onChange={(e) => setOmitUnmatched(e.target.checked)}
                    className="rounded text-indigo-600"
                  />
                  <span>Omitir referências sem resultado (0 produtos)</span>
                </label>
              </div>
            </div>

            <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-xl">
              <table className="w-full text-xs text-left text-slate-600 dark:text-slate-400">
                <thead className="bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-bold">
                  <tr>
                    <th className="p-3"># Linha</th>
                    <th className="p-3">Valor na Planilha</th>
                    <th className="p-3">Valor Encontrado em Products</th>
                    <th className="p-3">Produtos Encontrados</th>
                    <th className="p-3">Usuários com a Ref.</th>
                    <th className="p-3">Usuários Afetados</th>
                    <th className="p-3">Organizações</th>
                    <th className="p-3">Alterações Propostas</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {displayedSampleDetails.length > 0 ? (
                    displayedSampleDetails.map((detail, i) => (
                      <tr key={i} className="hover:bg-slate-50/50 dark:hover:bg-slate-800/30">
                        <td className="p-3 font-semibold">{detail.rowNumber}</td>
                        <td className="p-3 font-mono font-bold text-slate-900 dark:text-white">{detail.reference}</td>
                        <td className="p-3 font-mono font-bold text-emerald-600 dark:text-emerald-400">
                          {detail.matchedDbValues && detail.matchedDbValues.length > 0 ? (
                            detail.matchedDbValues.join(', ')
                          ) : (
                            <span className="text-slate-400 italic font-normal">-</span>
                          )}
                        </td>
                        <td className="p-3 font-bold">{detail.matchedProductsCount}</td>
                        <td className="p-3 font-semibold">{detail.totalUsersCount ?? detail.affectedUsersCount ?? 0} user(s)</td>
                        <td className="p-3 font-bold text-indigo-600 dark:text-indigo-400">{detail.affectedUsersCount ?? 0} user(s)</td>
                        <td className="p-3">{detail.affectedOrganizationsCount} org(s)</td>
                        <td className="p-3">
                          {detail.proposedChanges.length > 0 ? (
                            <div className="space-y-1">
                              {detail.proposedChanges.map((c, ci) => (
                                <div key={ci} className="text-[11px] font-mono">
                                  <span className="font-semibold text-slate-700 dark:text-slate-300">{c.targetField}:</span>{' '}
                                  <span className="text-rose-500">{String(c.oldValue)}</span> &rarr;{' '}
                                  <span className="text-emerald-600 dark:text-emerald-400 font-bold">{String(c.newValue)}</span>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <span className="text-slate-400 italic">Sem alterações</span>
                          )}
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={8} className="p-6 text-center text-slate-400 italic">
                        {previewResult.sampleDetails.length > 0 ? (
                          <div className="space-y-1">
                            <div>Nenhuma referência nesta amostra atende aos filtros atuais.</div>
                            <div className="flex justify-center gap-3 text-xs not-italic pt-1">
                              {omitNoChanges && (
                                <button onClick={() => setOmitNoChanges(false)} className="text-indigo-600 dark:text-indigo-400 underline font-semibold cursor-pointer">
                                  Desmarcar 'Omitir referências sem alteração'
                                </button>
                              )}
                              {omitUnmatched && (
                                <button onClick={() => setOmitUnmatched(false)} className="text-indigo-600 dark:text-indigo-400 underline font-semibold cursor-pointer">
                                  Desmarcar 'Omitir referências sem resultado'
                                </button>
                              )}
                            </div>
                          </div>
                        ) : (
                          'Nenhuma linha encontrada no preview.'
                        )}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            <p className="text-[11px] text-slate-500 dark:text-slate-400 bg-slate-50 dark:bg-slate-800/60 p-2.5 rounded-lg border border-slate-200/80 dark:border-slate-800 flex items-center justify-between">
              <span>
                ℹ️ <strong>Nota:</strong> A tabela acima exibe uma amostra para conferência visual. Na execução real (Etapa 7), <strong>todos os {previewResult.matchedProducts || 0} produtos</strong> encontrados em <strong>{previewResult.matchedRows || 0} linhas da planilha</strong> serão atualizados.
              </span>
            </p>
          </div>

          {/* Critical confirmation if large dataset update */}
          {previewResult.criticalConfirmationRequired && (
            <div className="p-4 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-xl space-y-2">
              <strong className="text-amber-800 dark:text-amber-300 font-bold flex items-center gap-2 text-sm">
                <AlertTriangle size={18} /> Confirmação Obrigatória
              </strong>
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Esta atualização altera mais de 30% dos registros. Digite <strong>ATUALIZAR</strong> para confirmar.
              </p>
              <input
                type="text"
                value={confirmationInput}
                onChange={(e) => setConfirmationInput(e.target.value)}
                placeholder="Digite ATUALIZAR"
                className="text-xs border rounded-lg p-2 dark:bg-slate-800 dark:border-slate-700"
              />
            </div>
          )}

          <div className="flex justify-between pt-4 border-t border-slate-100 dark:border-slate-800">
            <button onClick={() => setStep(5)} className="px-4 py-2 text-slate-600 text-sm hover:underline font-medium">
              Voltar
            </button>
            <button
              onClick={handleStartExecution}
              disabled={isExecuting || !previewResult.matchedProducts || !previewResult.changedProducts}
              className="bg-emerald-600 hover:bg-emerald-700 text-white font-medium px-6 py-2.5 rounded-xl text-sm flex items-center gap-2 shadow-sm"
            >
              Confirmar e Executar Atualização <ArrowRight size={16} />
            </button>
          </div>
        </div>
      )}

      {/* STEP 7: EXECUÇÃO */}
      {step === 7 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-8 text-center space-y-6 shadow-sm">
          <div className="mx-auto w-16 h-16 bg-indigo-50 dark:bg-indigo-950 text-indigo-600 rounded-full flex items-center justify-center">
            {isExecuting && !liveTerminal ? <RefreshCw size={32} className="animate-spin" /> : liveProgress?.status === 'completed' ? <CheckCircle2 size={32} /> : <AlertTriangle size={32} />}
          </div>
          <div>
            <h3 className="text-xl font-bold text-slate-900 dark:text-white">{liveTerminal ? `Etapa 7: Servidor — ${liveProgress?.status === 'completed' ? 'Concluído' : liveProgress?.status === 'failed' ? 'Falhou' : 'Concluído com falhas'}` : executionError ? 'Etapa 7: Execução interrompida ou não confirmada' : 'Etapa 7: Executando Atualização por Lotes'}</h3>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
              {liveProgress?.error_message || executionError || executionMessage}
              {executionError && <span className="block mt-2">Consulte o histórico antes de iniciar outra atualização. Algumas alterações podem ter sido aplicadas.</span>}
              {jobId && <span className="block mt-2 font-mono text-xs">Job: {jobId} · <a className="underline" href={`/admin/produtos/atualizacao-inteligente/monitor?jobId=${encodeURIComponent(jobId)}`} target="_blank" rel="noopener noreferrer">Abrir acompanhamento</a></span>}
            </p>
          </div>

          <div className="max-w-md mx-auto space-y-3">
            {liveProgress && <p className="text-xs text-slate-500">Status do banco: {liveProgress.status} · Linhas concluídas: {liveProgress.next_row_index}/{liveProgress.expected_rows ?? liveProgress.total_rows}{liveProgress.active_chunk_end != null ? ` · Lote reservado até ${liveProgress.active_chunk_end}` : ''}</p>}
            {timing && !progressConnectionError && <p className="text-xs text-slate-500">Fila: {formatProductUpdateDuration(timing.queueSeconds)} · Decorrido (inclui pausas): {formatProductUpdateDuration(timing.elapsedSeconds)} · Total: {formatProductUpdateDuration(timing.totalSeconds)}{timing.committedWorkerSeconds !== null && ` · Lotes confirmados: ${formatProductUpdateDuration(timing.committedWorkerSeconds)}`}</p>}
            {liveProgress && canEstimateProductUpdate(liveProgress, progressObservedAt) && !progressConnectionError && <p className="text-xs text-slate-500">{estimate ? `Ritmo médio decorrido: ${estimate.rowsPerMinute.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} linhas/min · Tempo restante estimado: ${formatEstimatedDuration(estimate.remainingSeconds)}` : 'Calculando ritmo e tempo restante após a conclusão dos primeiros lotes…'}</p>}
            {progressConnectionError && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">Consulta de progresso indisponível. O processamento pode continuar; os contadores podem estar desatualizados.</p>}
            <div className="flex justify-between text-xs font-bold text-indigo-600 dark:text-indigo-400">
              <span>Linhas concluídas (por lote)</span>
              <span>{livePercent}%</span>
            </div>
            <div className="w-full bg-slate-100 dark:bg-slate-800 h-3 rounded-full overflow-hidden">
              <div className="bg-indigo-600 h-full transition-all duration-300 rounded-full" style={{ width: `${livePercent}%` }}></div>
            </div>

            <div className="grid grid-cols-4 gap-2 text-center pt-2">
              <div className="p-2 bg-slate-50 dark:bg-slate-800 rounded-lg text-xs">
                <span className="block text-slate-400">Processados</span>
                <span className="font-bold">{liveProgress ? liveProgress.next_row_index : execStats.processed}</span>
              </div>
              <div className="p-2 bg-emerald-50 dark:bg-emerald-950/40 rounded-lg text-xs text-emerald-600">
                <span className="block">Aplicados</span>
                <span className="font-bold">{liveProgress ? liveProgress.changed_rows : execStats.applied}</span>
              </div>
              <div className="p-2 bg-slate-50 dark:bg-slate-800 rounded-lg text-xs">
                <span className="block text-slate-400">{liveProgress ? 'Sem alteração (RPC)' : 'Ignorados / sem alteração'}</span>
                <span className="font-bold">{liveProgress ? liveProgress.unchanged_rows : execStats.skipped}</span>
              </div>
              <div className="p-2 bg-rose-50 dark:bg-rose-950/40 rounded-lg text-xs text-rose-600">
                <span className="block">Falhas</span>
                <span className="font-bold">{liveProgress ? liveProgress.failed_rows + liveProgress.conflict_rows : execStats.failed}</span>
              </div>
            </div>
          </div>
          {!isExecuting && executionError && !liveTerminal && (
            <p className="text-xs text-amber-700 dark:text-amber-300">Verifique o histórico de jobs antes de recarregar a página ou tentar novamente. Nenhuma retomada automática será feita.</p>
          )}
        </div>
      )}

      {/* STEP 8: RESULTADO */}
      {step === 8 && (() => {
        const hasFailures = execStats.failed > 0 || !!executionError || terminalSummary?.status === 'failed' || terminalSummary?.status === 'partially_completed';
        const isPartialCompletion = hasFailures && execStats.applied > 0;
        const isTotalFailure = hasFailures && execStats.applied === 0;

        const failureSummaryMap = new Map<string, number>();
        for (const f of jobFailures) {
          const msg = f.errorMessage || 'Falha ao aplicar alteração';
          failureSummaryMap.set(msg, (failureSummaryMap.get(msg) || 0) + 1);
        }
        const failureSummary = Array.from(failureSummaryMap.entries()).map(([msg, count]) => ({ msg, count }));

        return (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-8 text-center space-y-6 shadow-sm">
            <div className={`mx-auto w-16 h-16 rounded-full flex items-center justify-center ${
              isPartialCompletion
                ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400'
                : isTotalFailure
                ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-400'
                : 'bg-emerald-50 dark:bg-emerald-950 text-emerald-600'
            }`}>
              {hasFailures ? <AlertTriangle size={36} /> : <CheckCircle2 size={36} />}
            </div>

            <div>
              <h3 className="text-2xl font-bold text-slate-900 dark:text-white">
                {isPartialCompletion
                  ? 'Atualização Concluída com Ressalvas'
                  : isTotalFailure
                  ? 'Atualização com Falhas'
                  : 'Atualização Concluída com Sucesso!'}
              </h3>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                {isPartialCompletion
                  ? 'A atualização foi aplicada, porém algumas linhas não puderam ser processadas devido a erros.'
                  : isTotalFailure
                  ? 'A execução falhou e nenhuma alteração foi aplicada no banco de dados.'
                  : 'Todos os lotes da planilha foram processados e aplicados no banco de dados.'}
              </p>
            </div>

            {executionError && <div role="alert" className="rounded-xl border border-rose-300 p-3 text-sm text-rose-700 dark:text-rose-300">{executionError}</div>}
            <div className="max-w-md mx-auto grid grid-cols-3 gap-3 text-center">
              <div className="p-4 bg-emerald-50 dark:bg-emerald-950/40 rounded-xl border border-emerald-100 dark:border-emerald-800">
                <span className="block text-xs font-bold text-emerald-600 uppercase">Aplicados</span>
                <span className="text-2xl font-extrabold text-emerald-700 dark:text-emerald-300">{execStats.applied}</span>
              </div>
              <div className="p-4 bg-slate-50 dark:bg-slate-800 rounded-xl">
                <span className="block text-xs font-bold text-slate-400 uppercase">{terminalSummary ? 'Sem alteração (RPC)' : 'Ignorados / sem alteração'}</span>
                <span className="text-2xl font-extrabold text-slate-700 dark:text-slate-300">{execStats.skipped}</span>
              </div>
              <div className="p-4 bg-rose-50 dark:bg-rose-950/40 rounded-xl border border-rose-100 dark:border-rose-800">
                <span className="block text-xs font-bold text-rose-600 uppercase">Falhas</span>
                <span className="text-2xl font-extrabold text-rose-700 dark:text-rose-300">{execStats.failed}</span>
              </div>
            </div>

            {/* Failure Summary Box */}
            {failureSummary.length > 0 && (
              <div className="p-4 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 rounded-xl text-left space-y-2 max-w-lg mx-auto">
                <strong className="text-rose-800 dark:text-rose-300 text-xs font-bold uppercase block">
                  Motivo das Falhas:
                </strong>
                <ul className="space-y-1.5 text-xs text-rose-700 dark:text-rose-300 font-mono">
                  {failureSummary.map(({ msg, count }, i) => (
                    <li key={i} className="flex items-center gap-2">
                      <span className="font-bold bg-rose-200 dark:bg-rose-900 text-rose-900 dark:text-rose-100 px-2 py-0.5 rounded text-[11px] shrink-0">
                        {count} &times;
                      </span>
                      <span>{msg}</span>
                    </li>
                  ))}
                </ul>

                <div className="pt-2 text-center">
                  <button
                    type="button"
                    onClick={() => setShowFailureDetails((prev) => !prev)}
                    className="text-xs font-bold text-rose-700 dark:text-rose-300 underline hover:text-rose-900 dark:hover:text-rose-100 cursor-pointer"
                  >
                    {showFailureDetails ? 'Ocultar detalhes das falhas' : 'Ver detalhes das falhas'}
                  </button>
                </div>
              </div>
            )}

            {/* Failure Details Table */}
            {showFailureDetails && jobFailures.length > 0 && (
              <div className="space-y-3 text-left max-w-3xl mx-auto pt-4 border-t border-slate-100 dark:border-slate-800">
                <h4 className="text-sm font-bold text-rose-600 dark:text-rose-400 flex items-center gap-2">
                  <AlertTriangle size={18} /> Detalhamento das Falhas ({jobFailures.length} exibidos)
                </h4>
                <div className="overflow-x-auto border border-rose-200 dark:border-rose-900/60 rounded-xl bg-rose-50/40 dark:bg-rose-950/30">
                  <table className="w-full text-xs text-left text-slate-700 dark:text-slate-300">
                    <thead className="bg-rose-100/70 dark:bg-rose-950/80 text-rose-900 dark:text-rose-200 font-bold border-b border-rose-200 dark:border-rose-900">
                      <tr>
                        <th className="p-3"># Linha Planilha</th>
                        <th className="p-3">Campo</th>
                        <th className="p-3">Alteração Proposta</th>
                        <th className="p-3">Status</th>
                        <th className="p-3">Motivo da Falha / Erro</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-rose-100 dark:divide-rose-900/40">
                      {jobFailures.map((f, fi) => (
                        <tr key={fi} className="hover:bg-rose-100/40 dark:hover:bg-rose-900/30">
                          <td className="p-3 font-semibold">{f.rowNumber}</td>
                          <td className="p-3 font-mono font-bold text-slate-800 dark:text-slate-200">{f.targetField}</td>
                          <td className="p-3 font-mono">
                            <span className="text-rose-500">{String(f.oldValue ?? 'null')}</span> &rarr;{' '}
                            <span className="font-bold text-emerald-600 dark:text-emerald-400">{String(f.newValue)}</span>
                          </td>
                          <td className="p-3 font-bold uppercase text-[10px]">
                            <span className={f.status === 'conflict' ? 'text-amber-600 dark:text-amber-400 bg-amber-100 dark:bg-amber-950 px-2 py-0.5 rounded-md' : 'text-rose-600 dark:text-rose-400 bg-rose-100 dark:bg-rose-950 px-2 py-0.5 rounded-md'}>
                              {f.status}
                            </span>
                          </td>
                          <td className="p-3 text-rose-800 dark:text-rose-300 font-medium">{f.errorMessage}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

          {rollbackResult && (
            <div className="p-4 bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 rounded-xl text-xs text-indigo-900 dark:text-indigo-300 max-w-md mx-auto">
              <strong className="font-bold block">Resultado do Rollback:</strong>
              <p>{rollbackResult.rolledBack} registros restaurados ao estado anterior com sucesso.</p>
            </div>
          )}

          <div className="flex justify-center gap-4 pt-4">
            <button
              onClick={handleRollback}
              disabled={isRollingBack || execStats.applied === 0}
              className="flex items-center gap-2 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 px-5 py-2.5 rounded-xl text-xs font-bold text-slate-700 dark:text-slate-300 transition-colors"
            >
              {isRollingBack ? <RefreshCw size={14} className="animate-spin" /> : <RotateCcw size={14} />}
              Desfazer Alterações (Rollback)
            </button>

            <button
              disabled={isRollingBack || isExecuting}
              onClick={() => {
                setJobId(null);
                setLiveProgress(null);
                setTerminalSummary(null);
                setProgressObservedAt(null);
                setProgressConnectionError(false);
                setPreviewError(null);
                setProgressPercent(0);
                setExecStats({ processed: 0, applied: 0, skipped: 0, failed: 0 });
                setRollbackResult(null);
                setJobFailures([]);
                setShowFailureDetails(false);
                setExecutionMessage('');
                setExecutionError(null);
                setStep(1);
                setMaxUnlockedStep(1);
                setFile(null);
                setAnalyzeData(null);
                setPreviewResult(null);
                setPreviewSnapshot(null);
                setMultiMode(false); setMultiMappings({}); setMultiPreview(null); setMultiSnapshot(null);
                setConfirmationInput('');
              }}
              className="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-6 py-2.5 rounded-xl text-xs transition-colors shadow-sm"
            >
              Nova Atualização
            </button>
          </div>
        </div>
      );
    })()}

      {/* MANUAL MODAL */}
      {showManualModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-lg w-full p-6 space-y-4 shadow-xl">
            <h3 className="text-lg font-bold text-slate-900 dark:text-white">Guia do Fluxo de Atualização Global</h3>
            <div className="space-y-2 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              <p><strong>1. Arquivo:</strong> Selecione a planilha Excel com seus dados.</p>
              <p><strong>2. Identificação:</strong> Escolha a coluna da planilha e o campo equivalente na tabela <code className="font-mono">products</code> (ex: reference_code).</p>
              <p><strong>3. Campos a Atualizar:</strong> Adicione os campos que deseja alterar (preço, ativo, lançamento, etc.).</p>
              <p><strong>4. Marca:</strong> Confira a marca reconhecida na aba inteira. Quando houver várias, selecione uma por processamento; sem coluna reconhecida, informe a marca manualmente.</p>
              <p><strong>5. Usuários:</strong> Escolha todos os usuários ou contas específicas para receber o update.</p>
              <p><strong>6. Preview:</strong> Confira o número exato de produtos e organizações encontrados antes de executar.</p>
              <p><strong>7. Execução &amp; 8. Resultado:</strong> Processamento em lotes seguros com opção de desfazimento (rollback).</p>
            </div>
            <div className="flex justify-end pt-2">
              <button
                onClick={() => setShowManualModal(false)}
                className="bg-indigo-600 text-white px-4 py-2 rounded-xl text-xs font-bold"
              >
                Entendi
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
