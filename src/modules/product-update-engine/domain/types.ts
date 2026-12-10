import { TargetLayer } from './field-registry';
import { ScopeConfig } from './layer-scope-matrix';

export type StructuredOperationType =
  | 'set'
  | 'clear'
  | 'add'
  | 'subtract'
  | 'multiply'
  | 'divide'
  | 'percentage_increase'
  | 'percentage_decrease'
  | 'round'
  | 'derive_base_reference';

export type ValueSourceType = 'fixed' | 'spreadsheet' | 'auto_derive';

export type FilterOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'starts_with'
  | 'ends_with'
  | 'in_list'
  | 'not_in_list'
  | 'greater_than'
  | 'greater_equal'
  | 'less_than'
  | 'less_equal'
  | 'is_empty'
  | 'is_not_empty';

export type FilterConnective = 'AND' | 'OR';

export type NormalizerRule =
  | 'trim'
  | 'uppercase'
  | 'lowercase'
  | 'remove_accents'
  | 'remove_hyphens'
  | 'remove_dots'
  | 'remove_invisible'
  | 'remove_spaces'
  | 'remove_slashes'
  | 'alphanumeric_only';

export interface SpreadsheetColumn {
  name: string;
  inferredType: 'text' | 'integer' | 'decimal' | 'currency' | 'boolean' | 'date';
  sampleValues: any[];
}

export interface IdentifierConfig {
  spreadsheetColumn: string;
  dbField: 'reference_code' | 'reference_id' | 'sku' | 'barcode' | string;
  normalizations: NormalizerRule[];
}

export interface BrandScopeConfig {
  mode: 'all' | 'specific';
  selectedBrandName?: string;
  spreadsheetBrandColumn?: string;
  spreadsheetBrandValue?: string; // Supplier label, not destination brand
}

export interface UserScopeConfig {
  mode: 'all' | 'specific';
  targetUserIds?: string[];
}

export interface FilterCondition {
  column: string;
  operator: FilterOperator;
  value: any;
}

export interface FilterGroup {
  connective: FilterConnective;
  conditions: FilterCondition[];
}

export interface UpdateActionConfig {
  targetLayer: TargetLayer;
  targetField: string; // Must be in UPDATE_FIELD_REGISTRY
  operation: StructuredOperationType;
  valueSource: ValueSourceType;
  sourceColumn?: string;
  fixedValue?: any;
}

export interface EngineConfiguration {
  sheetName: string;
  identifier: IdentifierConfig;
  brandScope?: BrandScopeConfig;
  userScope?: UserScopeConfig;
  filters?: FilterGroup;
  actions: UpdateActionConfig[];
  scope?: ScopeConfig;
  configHash?: string;
}

export interface AnalyzeSpreadsheetResult {
  fileName: string;
  fileHash: string;
  sheets: string[];
  selectedSheet: string;
  columns: SpreadsheetColumn[];
  sampleRows: Record<string, any>[];
  brandSummaries?: { column: string; missingRows: number; brands: { name: string; rows: number }[] }[];
  totalRows: number;
  error?: string;
}

export type InvalidIdentifierReason =
  | 'MISSING_BRAND'
  | 'MISSING_REFERENCE'
  | 'MISSING_BRAND_AND_REFERENCE';

export type PreviewStatus =
  | 'READY'
  | 'PARTIAL_CHANGE'
  | 'NO_CHANGE'
  | 'NOT_FOUND'
  | 'PARTIAL_AMBIGUITY'
  | 'AMBIGUOUS_IN_ORGANIZATION'
  | 'INVALID_IDENTIFIER'
  | 'SKIPPED_FILTER'
  | 'ERROR';

export interface OrganizationPreviewItem {
  organizationId: string;
  organizationName?: string;
  productId: string;
  productName: string;
  status: 'READY' | 'NO_CHANGE' | 'AMBIGUOUS' | 'ERROR';
  proposedChanges: {
    targetLayer: TargetLayer;
    targetField: string;
    oldValue: any;
    newValue: any;
    actionType: StructuredOperationType;
  }[];
}

export interface PreviewRowDetail {
  rowNumber: number;
  brand?: string;
  reference?: string;
  lookupKey?: string;
  rawIdentifierValues: Record<string, any>;
  normalizedIdentifierValues: Record<string, string>;
  matchedProductId?: string;
  matchedProductName?: string;
  matchedProductsCount: number;
  affectedOrganizationsCount: number;
  changedCount: number;
  noChangeCount: number;
  ambiguousOrganizationsCount: number;
  invalidReason?: InvalidIdentifierReason;
  filterMatched: boolean;
  proposedChanges: {
    targetLayer: TargetLayer;
    targetField: string;
    oldValue: any;
    newValue: any;
    actionType: StructuredOperationType;
  }[];
  organizationBreakdown?: OrganizationPreviewItem[];
  matchedDbValues?: string[];
  totalUsersCount?: number;
  affectedUsersCount?: number;
  status: PreviewStatus;
  message?: string;
}

export interface BrandBreakdownStats {
  brand: string;
  referenceCount: number;
  matchedProductsCount: number;
  affectedOrganizationsCount: number;
  changedProductsCount: number;
}

export interface PreviewEngineResult {
  planId?: string;
  fileHash?: string;
  configHash?: string;
  totalRows: number;
  eligibleRows?: number;
  matchingDiagnostics?: { dbField: string; brand: string; userMode: string; candidates: number; scopedCandidates: number; uniqueLookupKeys: number };
  canonicalBrandName?: string;
  consolidatedOperations?: number;
  repeatedIdentifiers?: number;
  matchedRows: number;
  matchedProducts?: number;
  affectedOrganizations?: number;
  changedRows: number;
  changedProducts?: number;
  changedFields?: number;
  noChangeProducts?: number;
  skippedRows: number;
  notFoundRows: number;
  invalidRows?: number;
  ambiguousOrganizationsRows?: number;
  brandsIncluded?: string[];
  brandBreakdown?: BrandBreakdownStats[];
  changedFieldsSummary?: Record<string, number>;
  criticalConfirmationRequired: boolean;
  criticalReason?: string;
  sampleDetails: PreviewRowDetail[];
  error?: string;
}

export interface JobProcessResult {
  jobId: string;
  status: 'completed' | 'partially_completed' | 'failed';
  totalProcessed: number;
  appliedCount: number;
  skippedCount: number;
  failedCount: number;
  errors: string[];
}


// Persisted V2 job counters, independent of the current browser request.
export interface OwnedJobProgress {
  status: string;
  total_rows: number;
  expected_rows: number | null;
  next_row_index: number;
  active_chunk_end: number | null;
  changed_rows: number;
  unchanged_rows: number;
  failed_rows: number;
  conflict_rows: number;
  started_at: string | null;
  completed_at: string | null;
  created_at?: string;
  active_worker_ms?: number | null;
  observed_at?: number;
  error_message: string | null;
  execution_mode?: 'browser' | 'background';
  worker_revision?: number;
  worker_last_progress_at?: string | null;
  worker_attempts?: number;
  worker_resume_count?: number;
  worker_paused?: boolean;
  worker_next_attempt_at?: string | null;
  worker_last_error?: string | null;
  worker_controls_enabled?: boolean;
}

export interface ProductUpdateTerminalSummary {
  status: 'completed' | 'partially_completed' | 'failed';
  applied: number;
  unchanged: number;
  conflicts: number;
  failed: number;
}


export interface MultiBrandMemberPreview {
  brand: string;
  eligibleRows: number;
  matchedRows: number;
  matchedProducts: number;
  changedProducts: number;
  changedFields: number;
  notFoundRows: number;
  invalidRows: number;
  consolidatedOperations: number;
  sampleDetails?: PreviewRowDetail[];
}
export interface MultiBrandPreviewResult {
  importId?: string;
  fileHash?: string;
  summary?: import('./multibrand-partition').BrandPartitionSummary;
  samples?: import('./multibrand-partition').UnassignedBrandRow[];
  members: MultiBrandMemberPreview[];
  error?: string;
}
export interface MultiBrandImportProgress {
  id: string;
  fileName: string;
  createdAt: string;
  status: string;
  summary: import('./multibrand-partition').BrandPartitionSummary;
  members: Array<MultiBrandMemberPreview & { jobId: string | null; progress: OwnedJobProgress | null }>;
}
