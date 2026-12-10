'use server';

import * as XLSX from 'xlsx';
import { backgroundProductUpdateEnabled, resumeProductUpdateEnabled, multiBrandProductUpdateEnabled, dispatchProductUpdate, dispatchProductUpdates } from './background-dispatch';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getActiveUserId } from '@/lib/auth-utils';
import { partitionMultiBrandRows, normalizeBrandLabel, type BrandMapping } from '../domain/multibrand-partition';
import { mergeEligibleCatalogOwners, retainEligibleCatalogOwners, type CatalogOwnerCountRow, type EligibleCatalogOwner } from '../domain/eligible-users';
import { getFieldDefinition } from '../domain/field-registry';
import { validateLayerScopeCompatibility } from '../domain/layer-scope-matrix';
import {
  AnalyzeSpreadsheetResult,
  EngineConfiguration,
  NormalizerRule,
  OwnedJobProgress,
  MultiBrandMemberPreview,
  MultiBrandPreviewResult,
  MultiBrandImportProgress,
  ProductUpdateTerminalSummary,
  OrganizationPreviewItem,
  PreviewEngineResult,
  PreviewRowDetail,
  PreviewStatus,
  SpreadsheetColumn,
} from '../domain/types';
import {
  applyStringNormalizations,
  computeStructuredOperation,
  evaluateFilterCondition,
  computeConfigHash,
  buildProductLookupKey,
  normalizeLookupValue,
  normalizeProductKey,
  IGNORE_FIELD,
  areValuesEqual,
} from './parser-utils';

async function requireProductUpdateAccess() {
  const userId = await getActiveUserId();
  if (!userId) {
    throw new Error('Usuário não autenticado.');
  }

  const supabase = await createClient();
  const {
    data: { user: authenticatedUser },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !authenticatedUser) {
    throw new Error('Sessão inválida ou expirada.');
  }

  if (authenticatedUser.id !== userId) {
    throw new Error(
      'Encerre o modo de acesso como outro usuário antes de utilizar a Atualização Inteligente.'
    );
  }
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('id, role, organization_id, company_id')
    .eq('id', userId)
    .maybeSingle();

  if (error || !profile) {
    throw new Error('Perfil não encontrado.');
  }

  const role = profile.role as string;
  const isMaster = role === 'master';
  const isAdmin = role === 'admin';
  const isCompanyAdmin = ['company_admin', 'admin_company'].includes(role);
  const isRepresentative = role === 'representative' || role === 'rep';

  // SEC-01B: liberacao temporaria apenas para a Torre de Controle.
  if (!isMaster) {
    throw new Error('Atualização Inteligente temporariamente restrita ao Master.');
  }

  return { userId, supabase, profile, isMaster, isAdmin, isCompanyAdmin, isRepresentative };
}

async function requireProductUpdateMaster() {
  const ctx = await requireProductUpdateAccess();
  if (!ctx.isMaster) {
    throw new Error('Acesso negado. Apenas usuários autorizados da Torre de Controle (role = master) podem executar atualizações globais.');
  }
  return ctx;
}

const requireProductUpdateAdmin = requireProductUpdateAccess;

function validateCompanyAdminScope(profile: any, scope: any): void {
  const role = profile.role as string;
  const isRepresentative = role === 'representative' || role === 'rep';
  if (isRepresentative) {
    const scopeType = scope?.type || 'USER';
    if (scopeType !== 'USER' && scopeType !== 'USER_AUTHORSHIP') {
      throw new Error('Acesso negado: Representantes autônomos só podem executar atualizações no escopo dos seus próprios produtos.');
    }
    return;
  }

  const isCompanyAdmin = ['company_admin', 'admin_company'].includes(profile.role);
  if (!isCompanyAdmin) return;

  const scopeType = scope?.type || 'GLOBAL';
  const targetOrgs = scope?.targetOrganizationIds || [];
  const targetCompanies = scope?.targetCompanyIds || [];

  if (scopeType !== 'COMPANY' && scopeType !== 'ORGANIZATION') {
    throw new Error('Acesso negado: Administradores de empresa só podem executar no escopo COMPANY ou ORGANIZATION.');
  }

  if (scopeType === 'COMPANY') {
    if (!profile.company_id || !targetCompanies.includes(profile.company_id)) {
      throw new Error('Acesso negado: Empresa fora do seu escopo.');
    }
  }

  if (scopeType === 'ORGANIZATION') {
    if (!profile.organization_id || !targetOrgs.includes(profile.organization_id)) {
      throw new Error('Acesso negado: Organização fora do seu escopo.');
    }
  }
}

// Escopo temporario de homologacao: catalogo global, marca especifica.
function validateSecureGlobalConfiguration(config: EngineConfiguration): void {
  const scope = config.scope;
  if (!scope || !['GLOBAL', 'PLATFORM_GLOBAL'].includes(scope.type)) {
    throw new Error('Escopo indisponível nesta versão de homologação.');
  }
  if (config.brandScope?.mode !== 'specific' || !config.brandScope.selectedBrandName?.trim()) {
    throw new Error('Selecione uma marca específica.');
  }
  const validIds = (ids: unknown): ids is string[] => Array.isArray(ids) &&
    ids.every(id => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id));
  if (config.userScope && !['all', 'specific'].includes(config.userScope.mode)) {
    throw new Error('Modo de usuários inválido.');
  }
  if (config.userScope?.mode === 'specific' &&
      (!validIds(config.userScope.targetUserIds) || !config.userScope.targetUserIds.length)) {
    throw new Error('Selecione pelo menos um usuário válido.');
  }
  for (const ids of [scope.targetUserIds, scope.targetCompanyIds, scope.targetOrganizationIds]) {
    if (ids !== undefined && !validIds(ids)) throw new Error('Lista de escopo inválida.');
  }
  const { dbField } = extractIdentifierConfig(config.identifier);
  if (!['reference_code', 'reference_id', 'sku', 'barcode'].includes(dbField)) {
    throw new Error('Identificador não autorizado nesta versão.');
  }
  if (!Array.isArray(config.actions) || !config.actions.length) throw new Error('Informe pelo menos uma ação.');
  const fields = new Set<string>();
  for (const act of config.actions) {
    const def = getFieldDefinition(act.targetLayer, act.targetField);
    if (!def || act.targetLayer !== 'global' || !def.allowGlobal || def.table !== 'products' ||
        !validateLayerScopeCompatibility(act.targetLayer, scope).valid) {
      throw new Error('Campo ou camada não autorizada.');
    }
    if (fields.has(def.column)) throw new Error('Não repita o mesmo campo em uma importação.');
    fields.add(def.column);
  }
  if (fields.has('brand') && fields.size !== 1) throw new Error('Alterações de marca exigem um processamento exclusivo.');
}

function filterProductsBySecureScope(products: any[], config: EngineConfiguration): any[] {
  const scope = config.scope!;
  return filterProductsByBrandScope(products, config.brandScope).filter(p => {
    const matches = (ids: string[] | undefined, value: unknown) => !ids?.length || ids.includes(String(value));
    return matches(scope.targetUserIds, p.user_id) &&
      matches(scope.targetCompanyIds, p.company_id) && matches(scope.targetOrganizationIds, p.organization_id) &&
      (config.userScope?.mode !== 'specific' || matches(config.userScope.targetUserIds, p.user_id));
  });
}

function extractIdentifierConfig(identifier: any): { spreadsheetColumn: string; dbField: string; normalizations: NormalizerRule[] } {
  const spreadsheetColumn = identifier?.spreadsheetColumn || identifier?.mappings?.find((m: any) => m.dbField !== 'brand')?.spreadsheetColumn || 'REFERENCIA';
  const dbField = identifier?.dbField || identifier?.mappings?.find((m: any) => m.dbField !== 'brand')?.dbField || 'reference_code';
  const normalizations: NormalizerRule[] = identifier?.normalizations && identifier.normalizations.length > 0
    ? identifier.normalizations
    : ['trim', 'uppercase'];

  return { spreadsheetColumn, dbField, normalizations };
}

function filterSpreadsheetRowsByBrand(
  rawData: Record<string, any>[],
  brandScope?: any,
  identifierMappings?: any[]
): Record<string, any>[] {
  if (!brandScope || brandScope.mode === 'all') {
    return rawData;
  }

  if (brandScope.mode !== 'specific') {
    throw new Error('Modo de seleção de marca inválido.');
  }

  const selectedBrand = String(
    brandScope.selectedBrandName || ''
  ).trim();

  if (!selectedBrand) {
    throw new Error('Selecione uma marca válida.');
  }

  const targetBrandNorm = normalizeProductKey(selectedBrand, { rules: ['trim', 'uppercase'] });

  // Explicit supplier label is separate from the canonical destination brand.
  const sourceLabel = brandScope.spreadsheetBrandValue;
  if (sourceLabel !== undefined && (typeof sourceLabel !== 'string' || !sourceLabel.trim() || !brandScope.spreadsheetBrandColumn)) {
    throw new Error('Identificação de origem inválida.');
  }
  let brandCol = brandScope.spreadsheetBrandColumn;
  if (!brandCol && identifierMappings) {
    brandCol = identifierMappings.find((m: any) => m.dbField === 'brand')?.spreadsheetColumn;
  }
  if (!brandCol && rawData.length > 0) {
    const keys = Object.keys(rawData[0]);
    const brandKeywords = ['marca', 'brand', 'fabricante', 'marca do produto'];
    brandCol = keys.find((k) => brandKeywords.includes(k.trim().toLowerCase()));
  }

  if (!brandCol) return rawData;
  if (!rawData.some(row => Object.prototype.hasOwnProperty.call(row, brandCol))) throw new Error('Coluna de marca inexistente na aba.');

  const filtered = rawData.filter((row) => {
    const val = row[brandCol];
    if (val === null || val === undefined || val === '') return false;
    const rowBrandNorm = normalizeProductKey(val, { rules: ['trim', 'uppercase'] });
    return rowBrandNorm === (sourceLabel === undefined ? targetBrandNorm : normalizeProductKey(sourceLabel, { rules: ['trim', 'uppercase'] }));
  });

  if (filtered.length === 0) {
    throw new Error(
      'Nenhuma linha da planilha corresponde à marca selecionada.'
    );
  }

  return filtered;
}
function filterProductsByBrandScope(
  products: any[],
  brandScope?: EngineConfiguration['brandScope']
): any[] {
  if (!brandScope || brandScope.mode === 'all') {
    return products;
  }

  if (brandScope.mode !== 'specific') {
    throw new Error('Escopo de marca inválido.');
  }

  const selectedBrand = String(
    brandScope.selectedBrandName || ''
  ).trim();

  if (!selectedBrand) {
    throw new Error('Marca não informada.');
  }

  const normalizedBrand = normalizeProductKey(
    selectedBrand,
    { rules: ['trim', 'uppercase'] }
  );

  return products.filter((product) => {
    const productBrand = normalizeProductKey(
      String(product.brand || ''),
      { rules: ['trim', 'uppercase'] }
    );

    return productBrand === normalizedBrand;
  });
}
// Retrieve the complete authorized brand universe, then compare normalized keys.
// An exact PostgREST IN on raw identifiers cannot implement normalized matching.
async function fetchProductsByBatches(
  queryClient: any,
  dbField: string,
  searchValues: string[],
  selectColumns: string,
  config: EngineConfiguration,
  normalizations: NormalizerRule[] = ['trim', 'uppercase']
): Promise<any[]> {
  const keys = new Set(searchValues.map(v => applyStringNormalizations(v, normalizations)).filter(Boolean));
  if (!keys.size) return [];
  const brand = config.brandScope?.selectedBrandName?.trim();
  if (!brand || config.brandScope?.mode !== 'specific') throw new Error('Marca específica obrigatória.');
  // Escape LIKE metacharacters; surrounding wildcards allow stored outer spaces.
  const pattern = '%' + brand.replace(/[\\%_]/g, ch => '\\' + ch) + '%';
  const products: any[] = [];
  let lastId: string | undefined;
  const PAGE_SIZE = 500;
  for (;;) {
    let query = queryClient.from('products').select(selectColumns)
      .ilike('brand', pattern).order('id', { ascending: true }).limit(PAGE_SIZE);
    if (lastId) query = query.gt('id', lastId);
    if (config.userScope?.mode === 'specific') query = query.in('user_id', config.userScope.targetUserIds);
    if (config.scope?.targetUserIds?.length) query = query.in('user_id', config.scope.targetUserIds);
    if (config.scope?.targetCompanyIds?.length) query = query.in('company_id', config.scope.targetCompanyIds);
    if (config.scope?.targetOrganizationIds?.length) query = query.in('organization_id', config.scope.targetOrganizationIds);
    const { data, error } = await query;
    if (error) throw new Error(`Erro ao consultar produtos (${dbField}): ${error.message}`);
    if (!data?.length) break;
    for (const product of data) {
      // Same normalization as the spreadsheet; final scope validation remains mandatory.
      if (keys.has(applyStringNormalizations(product[dbField], normalizations))) products.push(product);
    }
    const nextId = data[data.length - 1].id;
    if (!nextId || nextId === lastId) throw new Error('Paginação de produtos sem avanço.');
    lastId = nextId;
  }
  return products;
}

function buildLookupMap(
  products: any[],
  dbField: string,
  normalizations: NormalizerRule[]
): Map<string, any[]> {
  const map = new Map<string, any[]>();

  for (const p of products) {
    const rawVal = p[dbField];
    if (rawVal === null || rawVal === undefined || rawVal === '') continue;

    const normVal = applyStringNormalizations(rawVal, normalizations);
    if (!normVal) continue;
    if (!map.has(normVal)) map.set(normVal, []);
    map.get(normVal)!.push(p);
  }

  return map;
}

// REC-07: index the full eligible sheet, not just the current execution chunk.
// The row index remains the original 1-based eligible-sheet index used by V2.
function duplicateIdentifierGroups(
  rows: Record<string, any>[], config: EngineConfiguration,
  spreadsheetColumn: string, normalizations: NormalizerRule[]
): Map<string, number[]> {
  const groups = new Map<string, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (config.filters?.conditions?.length) {
      const results = config.filters.conditions.map(c => evaluateFilterCondition(row[c.column], c.operator, c.value));
      if (!(config.filters.connective === 'OR' ? results.some(Boolean) : results.every(Boolean))) continue;
    }
    const key = applyStringNormalizations(row[spreadsheetColumn], normalizations);
    if (!key) continue;
    const group = groups.get(key);
    if (group) group.push(i);
    else groups.set(key, [i]);
  }
  for (const [key, group] of groups) if (group.length < 2) groups.delete(key);
  return groups;
}

// Determine a single canonical row per physical product/field. Compare even
// proposals equal to the current DB value, so A vs B cannot hide as NO_CHANGE.
function planDuplicateOperations(
  rows: Record<string, any>[], groups: Map<string, number[]>,
  lookupMap: Map<string, any[]>, config: EngineConfiguration
): { firstRows: Map<string, number>; consolidated: number } {
  const firstRows = new Map<string, number>();
  let consolidated = 0;
  for (const [key, indices] of groups) {
    for (const product of lookupMap.get(key) || []) {
      for (const act of config.actions) {
        const def = getFieldDefinition(act.targetLayer, act.targetField);
        if (!def) continue;
        const operationKey = `${product.id}:${def.column}`;
        let firstIndex: number | undefined;
        let firstValue: any;
        let firstSource: string | undefined;
        for (const index of indices) {
          const source = act.valueSource === 'fixed' ? act.fixedValue :
            (act.sourceColumn ? rows[index][act.sourceColumn] : undefined);
          const value = computeStructuredOperation(product[def.column], source, act.operation, def.type);
          if (value === IGNORE_FIELD) continue;
          if (value === 'INVALID_VALUE') {
            throw new Error(`Valor inválido em referência repetida '${key}', linha elegível ${index + 1}, campo ${def.column}.`);
          }
          // For state-dependent operations require the same operand as well as
          // the same result. Prevent a later chunk from applying an increment twice.
          const stateDependent = !['set', 'clear', 'round'].includes(act.operation);
          const sourceKey = String(source ?? '').trim();
          if (firstIndex === undefined) {
            firstIndex = index;
            firstValue = value;
            firstSource = sourceKey;
            firstRows.set(operationKey, index + 1);
          } else {
            // Strict equality of the computed value (including null vs false).
            // JSON strings with different formatting are conservatively rejected.
            if (JSON.stringify(firstValue) !== JSON.stringify(value) ||
                (stateDependent && firstSource !== sourceKey)) {
              throw new Error(`Conflito na referência '${key}', campo ${def.column}, linhas elegíveis ${firstIndex + 1} e ${index + 1}. Use SKU/EAN ou corrija os valores da planilha.`);
            }
            consolidated++;
          }
        }
      }
    }
  }
  return { firstRows, consolidated };
}

async function resolveCanonicalBrandName(supabase: any, brandId?: string): Promise<string> {
  if (!brandId || !brandId.trim()) return '';
  const trimmedId = brandId.trim();
  try {
    const { data: bData } = await supabase.from('brands').select('name').eq('id', trimmedId).maybeSingle();
    return bData?.name ? bData.name.trim() : '';
  } catch {
    return '';
  }
}

export async function getBrandUsersAction(brandId?: string): Promise<Array<{ id: string; full_name?: string; email?: string }>> {
  try {
    const { supabase, profile, isMaster } = await requireProductUpdateAccess();
    if (!brandId || !brandId.trim()) {
      return [];
    }

    const isGlobalScope = true;
    const queryClient = isMaster && isGlobalScope ? createAdminClient() : supabase;
    const canonicalBrandName = await resolveCanonicalBrandName(queryClient, brandId);
    if (!canonicalBrandName) return [];

    const { data: prods, error: prodErr } = await queryClient
      .from('products')
      .select('user_id')
      .ilike('brand', canonicalBrandName)
      .not('user_id', 'is', null);

    if (prodErr || !prods || prods.length === 0) return [];

    const rawUserIds = prods.map((p: any) => p.user_id).filter(Boolean);
    const userIds = Array.from(new Set(rawUserIds)) as string[];
    if (userIds.length === 0) return [];

    const { data: profilesData, error: profErr } = await queryClient
      .from('profiles')
      .select('id, full_name, email')
      .in('id', userIds);

    if (profErr || !profilesData) return [];
    return profilesData.map((pr: any) => ({
      id: pr.id,
      full_name: pr.full_name || '',
      email: pr.email || '',
    }));
  } catch (err: any) {
    console.error('Erro em getBrandUsersAction:', err);
    return [];
  }
}

// REC-16: query the real destination catalog universe; never trust a list of
// profiles supplied by the browser. Keep the canonical brand normalization
// identical to filterProductsByBrandScope and keep global semantics unchanged.
async function loadEligibleCatalogOwners(userId: string, requestedBrands: string[], scope?: EngineConfiguration['scope']): Promise<EligibleCatalogOwner[]> {
  if (!Array.isArray(requestedBrands) || requestedBrands.length === 0 || requestedBrands.length > 50 || requestedBrands.some(b => typeof b !== 'string' || !b.trim() || b.trim().length > 128)) throw new Error('Selecione marcas de destino válidas.');
  const normalize = (b: string) => normalizeProductKey(b, {rules: ['trim', 'uppercase']});
  const brands = [...new Map(requestedBrands.map(b => [normalize(b), b.trim()])).values()];
  const {data, error} = await createAdminClient().rpc('product_update_eligible_users', {
    p_owner_id:userId, p_brands:brands, p_user_ids:scope?.targetUserIds || null,
    p_company_ids:scope?.targetCompanyIds || null, p_organization_ids:scope?.targetOrganizationIds || null,
  });
  if (error || !Array.isArray(data)) throw new Error(error?.message || 'Não foi possível consultar os catálogos elegíveis.');
  return mergeEligibleCatalogOwners(data as CatalogOwnerCountRow[], brands, normalize);
}

export async function getEligibleProductUpdateUsersAction(brands: string[]): Promise<{ owners: EligibleCatalogOwner[]; error?: string }> {
  try {
    const {userId} = await requireProductUpdateMaster();
    return {owners:await loadEligibleCatalogOwners(userId, brands)};
  } catch (err) { return {owners:[],error:err instanceof Error ? err.message : 'Não foi possível consultar os catálogos.'}; }
}

async function assertEligibleSelectedOwners(userId: string, config: EngineConfiguration, brands: string[]) {
  if (config.userScope?.mode !== 'specific') return;
  const ids = config.userScope.targetUserIds || [];
  const owners = await loadEligibleCatalogOwners(userId, brands, config.scope);
  if (retainEligibleCatalogOwners(ids, owners).length !== new Set(ids).size || !ids.length) {
    throw new Error('Um ou mais usuários não possuem as marcas selecionadas dentro do escopo atual. Volte à etapa 5 e atualize a seleção.');
  }
}

async function calculateFileHash(arrayBuffer: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function getDynamicProductSelectColumns(actions: EngineConfiguration['actions']): string {
  const actionCols = actions
    .map((act) => getFieldDefinition(act.targetLayer, act.targetField)?.column)
    .filter((col): col is string => Boolean(col));

  const baseCols = [
    'id',
    'reference_code',
    'reference_id',
    'sku',
    'barcode',
    'brand',
    'name',
    'color_nome',
    'price',
    'is_active',
    'is_launch',
    'colecao',
    'user_id',
    'organization_id',
    'company_id',
  ];

  return Array.from(new Set([...baseCols, ...actionCols])).join(', ');
}

function applyScopeToQuery(query: any, scope: EngineConfiguration['scope'], defaultOrgId?: string) {
  const scopeType = scope?.type || 'GLOBAL';
  const targetOrgs = scope?.targetOrganizationIds || scope?.targetCompanyIds || [];
  const targetUsers = scope?.targetUserIds || [];

  if (scopeType === 'PLATFORM_GLOBAL' || scopeType === 'GLOBAL') {
    return query;
  }

  if (scopeType === 'ORGANIZATION' || scopeType === 'COMPANY') {
    const orgId = targetOrgs[0] || defaultOrgId;
    if (orgId) {
      return query.or(`organization_id.eq.${orgId},company_id.eq.${orgId},user_id.eq.${orgId}`);
    }
  } else if (scopeType === 'ORGANIZATION_LIST') {
    if (targetOrgs.length > 0) {
      const listStr = targetOrgs.join(',');
      return query.or(`organization_id.in.(${listStr}),company_id.in.(${listStr}),user_id.in.(${listStr})`);
    }
  } else if (scopeType === 'USER' || scopeType === 'USER_AUTHORSHIP') {
    if (targetUsers.length > 0) {
      return query.in('user_id', targetUsers);
    }
  }
  return query;
}

// Read-only inference using the chosen identifier, never the filename or sheet name.
export async function detectDestinationBrandsAction(formData: FormData, identifierColumn: string, dbField: string, sourceColumn?: string, sourceValue?: string): Promise<{ brands: string[]; error?: string }> {
  try {
    await requireProductUpdateMaster();
    if (!['reference_code', 'reference_id', 'sku', 'barcode'].includes(dbField)) throw new Error('Identificador inválido.');
    const file = formData.get('file') as File | null;
    if (!file) throw new Error('Arquivo ausente.');
    const workbook = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array', dense: true });
    const sheet = String(formData.get('sheetName') || workbook.SheetNames[0]);
    if (!workbook.SheetNames.includes(sheet)) throw new Error('Aba inválida.');
    const rows = XLSX.utils.sheet_to_json<Record<string, any>>(workbook.Sheets[sheet], { defval: '', raw: false });
    const eligible = sourceColumn && sourceValue ? rows.filter(row => String(row[sourceColumn] ?? '').trim().toUpperCase() === sourceValue.trim().toUpperCase()) : rows;
    const values = [...new Set(eligible.map(row => String(row[identifierColumn] ?? '').trim()).filter(Boolean))];
    const client = createAdminClient();
    const brands = new Set<string>();
    for (let i = 0; i < values.length; i += 50) {
      let lastId: string | undefined;
      for (;;) {
        let query = client.from('products').select('id,brand').in(dbField, values.slice(i, i + 50)).order('id').limit(500);
        if (lastId) query = query.gt('id', lastId);
        const { data, error } = await query;
        if (error) throw new Error(error.message);
        if (!data?.length) break;
        for (const row of data) if (row.brand?.trim()) brands.add(row.brand.trim().toUpperCase());
        const nextId = data[data.length - 1].id;
        if (!nextId || nextId === lastId) throw new Error('Paginação sem avanço.');
        lastId = nextId;
      }
    }
    return { brands: [...brands].sort() };
  } catch (err: any) {
    return { brands: [], error: err.message || 'Falha ao identificar marcas.' };
  }
}

export async function analyzeSpreadsheetAction(formData: FormData): Promise<AnalyzeSpreadsheetResult> {
  try {
    await requireProductUpdateAccess();

    const file = formData.get('file') as File | null;
    if (!file) return { fileName: '', fileHash: '', sheets: [], selectedSheet: '', columns: [], sampleRows: [], totalRows: 0, error: 'Nenhum arquivo enviado.' };

    const arrayBuffer = await file.arrayBuffer();
    const fileHash = await calculateFileHash(arrayBuffer);
    const workbook = XLSX.read(new Uint8Array(arrayBuffer), {
      type: 'array',
      dense: true,
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
    });

    if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
      return { fileName: file.name, fileHash, sheets: [], selectedSheet: '', columns: [], sampleRows: [], totalRows: 0, error: 'O arquivo Excel não contém abas válidas.' };
    }

    const requestedSheet = formData.get('sheetName');
    const selectedSheet = typeof requestedSheet === 'string' && requestedSheet ? requestedSheet : workbook.SheetNames[0];
    if (!workbook.SheetNames.includes(selectedSheet)) throw new Error('Aba inválida.');
    const worksheet = workbook.Sheets[selectedSheet];
    const rawData: Record<string, any>[] = XLSX.utils.sheet_to_json(worksheet, { defval: '', raw: false });

    if (rawData.length === 0) {
      return { fileName: file.name, fileHash, sheets: workbook.SheetNames, selectedSheet, columns: [], sampleRows: [], totalRows: 0, error: 'A aba selecionada está vazia.' };
    }

    const totalRows = rawData.length;
    const headerKeys = Object.keys(rawData[0]);
    const brandColumns = headerKeys.filter(key => /^(marca|brand|fabricante|marca do produto)$/i.test(key.trim()));
    const brandSummaries = brandColumns.map(column => {
      const counts = new Map<string, number>();
      let missingRows = 0;
      for (const row of rawData) {
        const name = String(row[column] ?? '').trim().toUpperCase();
        if (!name) { missingRows++; continue; }
        counts.set(name, (counts.get(name) || 0) + 1);
      }
      return { column, missingRows, brands: Array.from(counts, ([name, rows]) => ({ name, rows })).sort((a,b) => a.name.localeCompare(b.name)) };
    });
    const columns: SpreadsheetColumn[] = headerKeys.map((key) => {
      const samples = rawData.slice(0, 5).map((row) => {
        const val = row[key];
        if (val === null || val === undefined) return '';
        if (typeof val === 'object') return String(val);
        return val;
      });
      let inferredType: SpreadsheetColumn['inferredType'] = 'text';

      const nonNullSample = samples.find((s) => s !== null && s !== undefined && s !== '');
      if (typeof nonNullSample === 'boolean' || ['sim', 'não', 'true', 'false', 'ativo', 'inativo'].includes(String(nonNullSample).toLowerCase())) {
        inferredType = 'boolean';
      } else if (typeof nonNullSample === 'number') {
        inferredType = Number.isInteger(nonNullSample) ? 'integer' : 'currency';
      } else if (typeof nonNullSample === 'string' && (nonNullSample.includes('R$') || nonNullSample.includes(','))) {
        inferredType = 'currency';
      }

      return {
        name: key,
        inferredType,
        sampleValues: JSON.parse(JSON.stringify(samples)),
      };
    });

    const plainSampleRows = JSON.parse(JSON.stringify(rawData.slice(0, 10)));

    return {
      fileName: file.name,
      fileHash,
      sheets: JSON.parse(JSON.stringify(workbook.SheetNames)),
      selectedSheet,
      columns,
      sampleRows: plainSampleRows,
      brandSummaries,
      totalRows,
    };
  } catch (err: any) {
    console.error('Erro em analyzeSpreadsheetAction:', err);
    return { fileName: '', fileHash: '', sheets: [], selectedSheet: '', columns: [], sampleRows: [], totalRows: 0, error: err.message || 'Erro ao analisar a planilha.' };
  }
}

interface PreparedBrandPreview {
  fileHash: string;
  sheetName: string;
  rawData: Record<string, any>[];
  eligibleRows: Record<string, any>[];
  products: any[];
  importId?: string;
  persistPlan: boolean;
}
export async function previewEngineAction(formData: FormData, configJsonStr: string): Promise<PreviewEngineResult> {
  return previewEngineInternal(formData, configJsonStr);
}
async function previewEngineInternal(formData: FormData, configJsonStr: string, prepared?: PreparedBrandPreview): Promise<PreviewEngineResult> {
  try {
    const { userId, supabase, profile, isMaster } = await requireProductUpdateAccess();
    const config: EngineConfiguration = JSON.parse(configJsonStr);

    validateCompanyAdminScope(profile, config.scope);
    validateSecureGlobalConfiguration(config);
    if (!prepared) await assertEligibleSelectedOwners(userId, config, [config.brandScope!.selectedBrandName!]);

    const isGlobalScope = ['PLATFORM_GLOBAL', 'GLOBAL'].includes(config.scope?.type || 'GLOBAL');
    const queryClient = isMaster && isGlobalScope ? createAdminClient() : supabase;

    for (const act of config.actions) {
      const fieldDef = getFieldDefinition(act.targetLayer, act.targetField);
      if (!fieldDef) {
        return { totalRows: 0, matchedRows: 0, changedRows: 0, skippedRows: 0, notFoundRows: 0, criticalConfirmationRequired: false, sampleDetails: [], error: `O campo '${act.targetField}' na camada '${act.targetLayer}' não consta na Whitelist permitida.` };
      }
    }

    const { spreadsheetColumn, dbField, normalizations } = extractIdentifierConfig(config.identifier);

    const file = formData.get('file') as File | null;
    if (!file) return { totalRows: 0, matchedRows: 0, changedRows: 0, skippedRows: 0, notFoundRows: 0, criticalConfirmationRequired: false, sampleDetails: [], error: 'Arquivo ausente.' };

    const configHash = computeConfigHash(config);
    let fileHash: string;
    let resolvedSheetName: string;
    let rawData: Record<string, any>[];
    if (prepared) {
      fileHash = prepared.fileHash; resolvedSheetName = prepared.sheetName; rawData = prepared.rawData;
    } else {
      const arrayBuffer = await file.arrayBuffer();
      fileHash = await calculateFileHash(arrayBuffer);
      const workbook = XLSX.read(new Uint8Array(arrayBuffer), { type: 'array', dense: true,
        cellFormula: false, cellHTML: false, cellStyles: false, cellDates: true });
      resolvedSheetName = config.sheetName || workbook.SheetNames[0];
      if (!workbook.SheetNames.includes(resolvedSheetName)) throw new Error('Aba inválida.');
      rawData = XLSX.utils.sheet_to_json(workbook.Sheets[resolvedSheetName], { defval: '', raw: false });
    }
    const eligibleRawData = prepared ? prepared.eligibleRows : filterSpreadsheetRowsByBrand(rawData, config.brandScope, (config.identifier as any).mappings);
    const eligibleRows = eligibleRawData.length;
    const selectColumns = getDynamicProductSelectColumns(config.actions);
    const rawSearchValues = eligibleRawData.map(row => row[spreadsheetColumn]);
    const productsList = prepared ? prepared.products : await fetchProductsByBatches(queryClient, dbField, rawSearchValues, selectColumns, config, normalizations);

    const scopedProducts = filterProductsBySecureScope(productsList, config);

    const lookupMap = buildLookupMap(
      scopedProducts,
      dbField,
      normalizations
    );

    const duplicateGroups = duplicateIdentifierGroups(eligibleRawData, config, spreadsheetColumn, normalizations);
    const duplicatePlan = planDuplicateOperations(eligibleRawData, duplicateGroups, lookupMap, config);
    const persistPlan = process.env.PRODUCT_UPDATE_PERSISTED_PLAN === "true" && prepared?.persistPlan !== false;
    const planned: Record<string, any>[] = [];
    const matchedProductIds = new Set<string>();
    const changedProductIds = new Set<string>();

    let matchedSpreadsheetRows = 0;
    let changedSpreadsheetRows = 0;
    let totalFieldsChangedCount = 0;
    let skippedFilterCount = 0;
    let notFoundCount = 0;
    let invalidCount = 0;
    let criticalFlag = false;

    const changedFieldsSummary: Record<string, number> = {};
    const affectedOrgsSet = new Set<string>();
    const changedSampleDetails: PreviewRowDetail[] = [];
    const noChangeSampleDetails: PreviewRowDetail[] = [];
    const unmatchedSampleDetails: PreviewRowDetail[] = [];

    for (let idx = 0; idx < eligibleRawData.length; idx++) {
      const row = eligibleRawData[idx];
      const rawVal = row[spreadsheetColumn];
      const normVal = applyStringNormalizations(rawVal, normalizations);

      if (!normVal) {
        invalidCount++;
        if (unmatchedSampleDetails.length < 50) {
          unmatchedSampleDetails.push({
            rowNumber: idx + 1,
            reference: String(rawVal || ''),
            lookupKey: normVal,
            rawIdentifierValues: { [spreadsheetColumn]: rawVal },
            normalizedIdentifierValues: { [dbField]: normVal },
            matchedProductsCount: 0,
            affectedOrganizationsCount: 0,
            changedCount: 0,
            noChangeCount: 0,
            ambiguousOrganizationsCount: 0,
            invalidReason: 'MISSING_REFERENCE',
            filterMatched: true,
            proposedChanges: [],
            status: 'INVALID_IDENTIFIER',
            message: 'Referência ausente ou vazia.',
          });
        }
        continue;
      }

      let passFilter = true;
      if (config.filters && config.filters.conditions && config.filters.conditions.length > 0) {
        const results = config.filters.conditions.map((cond) => evaluateFilterCondition(row[cond.column], cond.operator, cond.value));
        passFilter = config.filters.connective === 'OR' ? results.some(Boolean) : results.every(Boolean);
      }

      if (!passFilter) {
        skippedFilterCount++;
        if (unmatchedSampleDetails.length < 50) {
          unmatchedSampleDetails.push({
            rowNumber: idx + 1,
            reference: String(rawVal),
            lookupKey: normVal,
            rawIdentifierValues: { [spreadsheetColumn]: rawVal },
            normalizedIdentifierValues: { [dbField]: normVal },
            matchedProductsCount: 0,
            affectedOrganizationsCount: 0,
            changedCount: 0,
            noChangeCount: 0,
            ambiguousOrganizationsCount: 0,
            filterMatched: false,
            proposedChanges: [],
            status: 'SKIPPED_FILTER',
            message: 'Ignorado pelos critérios de filtro.',
          });
        }
        continue;
      }

      const allMatchedProds = lookupMap.get(normVal) || [];

      if (allMatchedProds.length === 0) {
        notFoundCount++;
        if (unmatchedSampleDetails.length < 50) {
          unmatchedSampleDetails.push({
            rowNumber: idx + 1,
            reference: String(rawVal),
            lookupKey: normVal,
            rawIdentifierValues: { [spreadsheetColumn]: rawVal },
            normalizedIdentifierValues: { [dbField]: normVal },
            matchedProductsCount: 0,
            totalUsersCount: 0,
            affectedUsersCount: 0,
            affectedOrganizationsCount: 0,
            changedCount: 0,
            noChangeCount: 0,
            ambiguousOrganizationsCount: 0,
            filterMatched: true,
            proposedChanges: [],
            status: 'NOT_FOUND',
            message: `Nenhum produto encontrado em ${dbField} com '${normVal}'.`,
          });
        }
        continue;
      }

      const totalUsersCount = new Set(allMatchedProds.map((p) => p.user_id).filter(Boolean)).size;

      // Filter candidate products by userScope
      let matchedProds = allMatchedProds;
      if (config.userScope?.mode === 'specific' && Array.isArray(config.userScope.targetUserIds) && config.userScope.targetUserIds.length > 0) {
        matchedProds = allMatchedProds.filter((p) => config.userScope!.targetUserIds!.includes(p.user_id));
      }

      if (matchedProds.length === 0) {
        notFoundCount++;
        if (unmatchedSampleDetails.length < 50) {
          unmatchedSampleDetails.push({
            rowNumber: idx + 1,
            reference: String(rawVal),
            lookupKey: normVal,
            rawIdentifierValues: { [spreadsheetColumn]: rawVal },
            normalizedIdentifierValues: { [dbField]: normVal },
            matchedProductsCount: 0,
            totalUsersCount,
            affectedUsersCount: 0,
            affectedOrganizationsCount: 0,
            changedCount: 0,
            noChangeCount: 0,
            ambiguousOrganizationsCount: 0,
            filterMatched: true,
            proposedChanges: [],
            status: 'NOT_FOUND',
            message: `Nenhum produto atende ao filtro de usuários selecionado.`,
          });
        }
        continue;
      }

      matchedSpreadsheetRows++;
      for (const prod of matchedProds) matchedProductIds.add(prod.id);

      const affectedUsersCount = new Set(matchedProds.map((p) => p.user_id).filter(Boolean)).size;
      const orgProdsMap = new Map<string, any[]>();
      for (const p of matchedProds) {
        const orgId = p.organization_id || 'unknown';
        if (!orgProdsMap.has(orgId)) orgProdsMap.set(orgId, []);
        orgProdsMap.get(orgId)!.push(p);
        affectedOrgsSet.add(orgId);
      }

      let lineChangedCount = 0;
      let lineNoChangeCount = 0;
      const proposedList: any[] = [];
      const orgBreakdown: OrganizationPreviewItem[] = [];

      for (const prod of matchedProds) {
        const orgId = prod.organization_id || 'unknown';
        let prodHasChange = false;
        const prodChanges: any[] = [];

        for (const act of config.actions) {
          const fieldDef = getFieldDefinition(act.targetLayer, act.targetField);
          if (!fieldDef) continue;

          const canonicalRow = duplicatePlan.firstRows.get(`${prod.id}:${fieldDef.column}`);
          if (canonicalRow !== undefined && canonicalRow !== idx + 1) continue;
          const currentDbVal = prod[fieldDef.column as keyof typeof prod];
          const valFromSpreadsheet = act.valueSource === 'fixed'
            ? act.fixedValue
            : (act.sourceColumn ? row[act.sourceColumn] : undefined);
          const newVal = computeStructuredOperation(currentDbVal, valFromSpreadsheet, act.operation, fieldDef.type);

          if (newVal === IGNORE_FIELD || newVal === 'INVALID_VALUE' || areValuesEqual(currentDbVal, newVal, fieldDef.type)) {
            continue;
          }

          if (persistPlan) {
            if (planned.length >= 250000) throw new Error('Plano excede 250 mil operações; divida a importação.');
            planned.push({ row_number: idx + 1, product_id: prod.id,
              company_id: prod.company_id ?? null, organization_id: prod.organization_id ?? null,
              user_id: prod.user_id ?? null, brand_snapshot: prod.brand ?? null,
              target_layer: act.targetLayer, target_table: fieldDef.table, target_record_id: prod.id,
              target_field: fieldDef.column, old_value: currentDbVal ?? null, new_value: newVal ?? null,
              action_type: act.operation });
          }
          prodHasChange = true;
          totalFieldsChangedCount++;
          changedFieldsSummary[act.targetField] = (changedFieldsSummary[act.targetField] || 0) + 1;

          const changeItem = {
            targetLayer: act.targetLayer,
            targetField: act.targetField,
            oldValue: currentDbVal,
            newValue: newVal,
            actionType: act.operation,
          };

          prodChanges.push(changeItem);
          proposedList.push(changeItem);
        }

        if (prodHasChange) {
          lineChangedCount++;
          changedProductIds.add(prod.id);
        } else {
          lineNoChangeCount++;
        }

        if (orgBreakdown.length < 20) {
          orgBreakdown.push({
            organizationId: orgId,
            productId: prod.id,
            productName: prod.name || prod.reference_code,
            status: prodHasChange ? 'READY' : 'NO_CHANGE',
            proposedChanges: prodChanges,
          });
        }
      }

      if (lineChangedCount > 0) {
        changedSpreadsheetRows++;
      }

      let rowStatus: PreviewStatus = 'READY';
      if (lineChangedCount > 0 && lineNoChangeCount > 0) {
        rowStatus = 'PARTIAL_CHANGE';
      } else if (lineChangedCount === 0 && lineNoChangeCount > 0) {
        rowStatus = 'NO_CHANGE';
      }

      const matchedDbValues = Array.from(
        new Set(
          matchedProds
            .map((p) => p[dbField])
            .filter((v) => v !== null && v !== undefined && v !== '')
            .map(String)
        )
      );

      const rowDetail: PreviewRowDetail = {
        rowNumber: idx + 1,
        reference: String(rawVal),
        lookupKey: normVal,
        rawIdentifierValues: { [spreadsheetColumn]: rawVal },
        normalizedIdentifierValues: { [dbField]: normVal },
        matchedProductId: matchedProds[0]?.id,
        matchedProductName: matchedProds[0]?.name || String(rawVal),
        matchedProductsCount: matchedProds.length,
        totalUsersCount,
        affectedUsersCount,
        affectedOrganizationsCount: orgProdsMap.size,
        matchedDbValues,
        changedCount: lineChangedCount,
        noChangeCount: lineNoChangeCount,
        ambiguousOrganizationsCount: 0,
        filterMatched: true,
        proposedChanges: proposedList,
        organizationBreakdown: orgBreakdown,
        status: rowStatus,
        message:
          rowStatus === 'READY'
            ? `${matchedProds.length} produto(s) em ${orgProdsMap.size} organização(ões).`
            : rowStatus === 'PARTIAL_CHANGE'
              ? `${lineChangedCount} a alterar, ${lineNoChangeCount} sem alteração.`
              : duplicateGroups.has(normVal) ? 'Sem alteração adicional (operações repetidas consolidadas ou valores já atualizados).' : 'Produtos localizados já estão atualizados.',
      };

      if (proposedList.length > 0) {
        if (changedSampleDetails.length < 50) {
          changedSampleDetails.push(rowDetail);
        }
      } else {
        if (noChangeSampleDetails.length < 50) {
          noChangeSampleDetails.push(rowDetail);
        }
      }
    }

    if (changedSpreadsheetRows > rawData.length * 0.3) {
      criticalFlag = true;
    }

    // Prioritize rows WITH proposed changes in the sample, then unchanged rows, then unmatched rows
    const sampleDetails = [
      ...changedSampleDetails,
      ...noChangeSampleDetails.slice(0, Math.max(0, 50 - changedSampleDetails.length)),
      ...unmatchedSampleDetails.slice(0, Math.max(0, 50 - changedSampleDetails.length - noChangeSampleDetails.length)),
    ];

    const result: PreviewEngineResult = {
      fileHash,
      configHash,
      totalRows: rawData.length,
      eligibleRows,
      matchingDiagnostics: {
        dbField, brand: config.brandScope!.selectedBrandName!,
        userMode: config.userScope?.mode || 'all',
        candidates: productsList.length,
        scopedCandidates: scopedProducts.length,
        uniqueLookupKeys: lookupMap.size,
      },
      matchedRows: matchedSpreadsheetRows,
      matchedProducts: matchedProductIds.size,
      affectedOrganizations: affectedOrgsSet.size,
      changedRows: changedSpreadsheetRows,
      changedProducts: changedProductIds.size,
      changedFields: totalFieldsChangedCount,
      changedFieldsSummary,
      noChangeProducts: matchedProductIds.size - changedProductIds.size,
      consolidatedOperations: duplicatePlan.consolidated,
      repeatedIdentifiers: duplicateGroups.size,
      skippedRows: skippedFilterCount,
      notFoundRows: notFoundCount,
      invalidRows: invalidCount,
      criticalConfirmationRequired: criticalFlag,
      criticalReason: criticalFlag ? 'Esta operação altera mais de 30% das linhas da planilha.' : undefined,
      sampleDetails: JSON.parse(JSON.stringify(sampleDetails)),
    };
    if (persistPlan && planned.length) {
      const admin = createAdminClient();
      const { data: plan, error } = await admin.from('product_update_plans').insert({
        owner_id: userId, file_name: file.name, sheet_name: resolvedSheetName,
        ...(prepared?.importId ? { import_id: prepared.importId } : {}),
        file_hash: fileHash, config_hash: configHash, configuration: config,
        total_rows: rawData.length, eligible_rows: eligibleRows, operation_count: planned.length,
        metrics: { matchedRows: result.matchedRows, matchedProducts: result.matchedProducts,
          changedRows: result.changedRows, changedProducts: result.changedProducts,
          changedFields: result.changedFields, affectedOrganizations: result.affectedOrganizations,
          notFoundRows: result.notFoundRows, invalidRows: result.invalidRows,
          criticalConfirmationRequired: result.criticalConfirmationRequired },
      }).select('id').single();
      if (error || !plan) throw new Error(error?.message || 'Falha ao criar plano.');
      try {
        for (let offset = 0; offset < planned.length; offset += 200) {
          const batch = planned.slice(offset, offset + 200).map(item => ({
            plan_id: plan.id, row_number: item.row_number, product_id: item.product_id,
            target_field: item.target_field, payload: item,
          }));
          const { error: insertError } = await admin.from('product_update_plan_items').insert(batch);
          if (insertError) throw new Error(insertError.message);
        }
        const { error: sealError } = await admin.rpc('seal_product_update_plan', { p_plan_id: plan.id });
        if (sealError) throw new Error(sealError.message);
        result.planId = plan.id;
      } catch (error) {
        await admin.from('product_update_plans').delete().eq('id', plan.id).eq('status', 'building');
        throw error;
      }
    }
    return result;
  } catch (err: any) {
    console.error('Erro em previewEngineAction:', err);
    return { totalRows: 0, matchedRows: 0, changedRows: 0, skippedRows: 0, notFoundRows: 0, criticalConfirmationRequired: false, sampleDetails: [], error: err.message || 'Erro ao gerar a prévia.' };
  }
}

export async function createJobAction(
  fileName: string,
  sheetName: string,
  totalRows: number,
  configJsonStr: string,
  fileHash?: string,
  metrics?: Record<string, any>,
  planId?: string,
  confirmation?: string
): Promise<{ jobId?: string; error?: string; background?: boolean; dispatchWarning?: string }> {
  try {
    const { userId, profile } = await requireProductUpdateAccess();
    const config: EngineConfiguration = JSON.parse(configJsonStr);
    validateCompanyAdminScope(profile, config.scope);
    validateSecureGlobalConfiguration(config);
    const configHash = computeConfigHash(config);
    config.configHash = configHash;

    const fullConfiguration = {
      ...config,
      metrics: metrics || {},
      previewGeneratedAt: new Date().toISOString(),
    };

    if (!fileHash || !/^[0-9a-f]{64}$/.test(fileHash)) {
      return { error: 'Hash SHA-256 da planilha obrigatório.' };
    }
    if (planId && process.env.PRODUCT_UPDATE_PERSISTED_PLAN !== 'true') throw new Error('Planejamento persistente desativado.');
    if (backgroundProductUpdateEnabled()) {
      if (!planId) throw new Error('Gere uma nova prévia para iniciar o worker.');
      const { data, error } = await createAdminClient().rpc('claim_product_update_background_plan', {
        p_plan_id: planId, p_owner_id: userId, p_file_hash: fileHash, p_config_hash: configHash, p_confirmation: confirmation || '',
      });
      if (error || !data?.jobId) throw new Error(error?.message || 'Não foi possível aprovar o job.');
      let dispatchWarning: string | undefined;
      if (['pending', 'processing'].includes(data.status)) {
        try { await dispatchProductUpdate(data.jobId, data.revision); }
        catch { dispatchWarning = 'Job autorizado e salvo, mas o envio ao worker não foi confirmado. Consulte o monitor; não crie outro job.'; }
      }
      return { jobId: data.jobId, background: true, dispatchWarning };
    }
    if (planId || process.env.PRODUCT_UPDATE_PERSISTED_PLAN === 'true') {
      if (!planId) throw new Error('Gere uma nova prévia para criar o plano persistente.');
      const { data, error } = await createAdminClient().rpc('claim_product_update_plan', {
        p_plan_id: planId, p_owner_id: userId, p_file_hash: fileHash, p_config_hash: configHash,
      });
      if (error || !data) throw new Error(error?.message || 'Plano não aprovado.');
      return { jobId: data as string };
    }
    await assertEligibleSelectedOwners(userId, config, [config.brandScope!.selectedBrandName!]);
    const { data: job, error: jobErr } = await createAdminClient()
      .from('product_update_jobs')
      .insert({
        security_version: 2,
        file_name: fileName,
        file_hash: fileHash || '',
        sheet_name: sheetName,
        total_rows: totalRows,
        configuration: fullConfiguration as any,
        status: 'pending',
        created_by: userId,
      })
      .select('id')
      .single();

    if (jobErr) return { error: jobErr.message };
    return { jobId: job.id };
  } catch (err: any) {
    return { error: err.message || 'Erro ao criar job.' };
  }
}

function terminalSummaryFromRpc(data: any): ProductUpdateTerminalSummary | undefined {
  if (!data || !['completed', 'partially_completed', 'failed'].includes(data.status)) return undefined;
  for (const key of ['applied', 'unchanged', 'conflicts', 'failed']) {
    if (!Number.isSafeInteger(data[key]) || data[key] < 0) return undefined;
  }
  return { status: data.status, applied: data.applied, unchanged: data.unchanged,
    conflicts: data.conflicts, failed: data.failed };
}

export async function processBatchChunkAction(
  jobId: string,
  chunkRowIndex: number,
  chunkSize: number,
  formData: FormData
): Promise<{ processed: number; applied: number; skipped: number; failed: number; isCompleted: boolean; terminal?: ProductUpdateTerminalSummary; error?: string }> {
  let finalizeOnError: ((message: string) => Promise<ProductUpdateTerminalSummary | undefined>) | undefined;
  let appliedInChunk = 0;
  let skippedInChunk = 0;
  let failedInChunk = 0;
  try {
    if (!Number.isSafeInteger(chunkRowIndex) || chunkRowIndex < 0 ||
        !Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > 500) {
      throw new Error('Índice ou tamanho de lote inválido.');
    }
    const { userId, supabase, profile, isMaster } = await requireProductUpdateAccess();

    const { data: job, error: jobErr } = await supabase
      .from('product_update_jobs')
      .select('*')
      .eq('id', jobId)
      .single();

    if (jobErr || !job) {
      return { processed: 0, applied: 0, skipped: 0, failed: 0, isCompleted: false, error: 'Job não encontrado.' };
    }

    if (job.created_by !== userId || job.security_version !== 2) {
      return { processed: 0, applied: 0, skipped: 0, failed: 0, isCompleted: false, error: 'Job legado ou de outro operador.' };
    }
    if (!['pending', 'processing'].includes(job.status)) {
      return { processed: 0, applied: 0, skipped: 0, failed: 0, isCompleted: false, error: 'Job não está disponível para processamento.' };
    }

    if (job.execution_mode === 'background') throw new Error('Job reservado ao worker. Consulte o monitor.');
    const config: EngineConfiguration = job.configuration as any;
    validateCompanyAdminScope(profile, config.scope);
    validateSecureGlobalConfiguration(config);

    const isGlobalScope = ['PLATFORM_GLOBAL', 'GLOBAL'].includes(config.scope?.type || 'GLOBAL');
    const queryClient = isMaster && isGlobalScope ? createAdminClient() : supabase;

    // Legacy jobs must not query a table that may not be deployed yet.
    let persistedPlan: any = null;
    if (job.configuration?.persistedPlanId) {
      const { data, error } = await queryClient.from('product_update_plans')
        .select('id,owner_id,eligible_rows,status,file_hash,config_hash').eq('job_id', jobId).maybeSingle();
      if (error || !data) throw new Error(error?.message || 'Plano persistente indisponível.');
      persistedPlan = data;
    }
    if (persistedPlan) {
      if (persistedPlan.owner_id !== userId || persistedPlan.status !== 'claimed' ||
          persistedPlan.file_hash !== job.file_hash || persistedPlan.id !== job.configuration?.persistedPlanId) {
        throw new Error('Plano fora do escopo do job.');
      }
      const chunkEnd = Math.min(chunkRowIndex + chunkSize, persistedPlan.eligible_rows);
      if (chunkEnd <= chunkRowIndex) throw new Error('Lote fora do plano.');
      const { error: reservationError } = await supabase.rpc('begin_product_update_chunk_v2', {
        p_job_id: jobId, p_start: chunkRowIndex, p_end: chunkEnd, p_total: persistedPlan.eligible_rows,
      });
      if (reservationError) throw new Error(reservationError.message);
      finalizeOnError = async message => {
        const { data, error } = await supabase.rpc('finalize_product_update_job_v2', { p_job_id: jobId, p_error: message });
        if (error) throw new Error(error.message);
        return terminalSummaryFromRpc(data);
      };
      let lastId = 0;
      for (;;) {
        const { data: items, error } = await queryClient.from('product_update_plan_items')
          .select('id,payload').eq('plan_id', persistedPlan.id).gt('row_number', chunkRowIndex)
          .lte('row_number', chunkEnd).gt('id', lastId).order('id').limit(200);
        if (error) throw new Error(error.message);
        if (!items?.length) break;
        const audit = items.map((item: any) => ({ ...item.payload, job_id: jobId, security_version: 2,
          operation_key: `${jobId}:${item.payload.product_id}:${item.payload.target_field}`, status: 'pending' }));
        const { data: inserted, error: insertError } = await queryClient.from('product_update_job_items').insert(audit).select('id');
        if (insertError || inserted?.length !== audit.length) throw new Error(insertError?.message || 'Auditoria incompleta.');
        const { data: applied, error: applyError } = await supabase.rpc('apply_product_update_batch', {
          p_job_id: jobId, p_rows: inserted.map((item: any) => ({ job_item_id: item.id })),
        });
        if (applyError) throw new Error(applyError.message);
        appliedInChunk += applied?.applied || 0;
        skippedInChunk += applied?.unchanged || 0;
        failedInChunk += (applied?.conflicts || 0) + (applied?.failed || 0);
        lastId = items[items.length - 1].id;
      }
      const { data: completion, error: completionError } = await supabase.rpc('complete_product_update_chunk_v2', {
        p_job_id: jobId, p_start: chunkRowIndex, p_end: chunkEnd,
      });
      if (completionError) throw new Error(completionError.message);
      finalizeOnError = undefined;
      return { processed: chunkEnd - chunkRowIndex, applied: appliedInChunk, skipped: skippedInChunk,
        failed: failedInChunk, isCompleted: completion?.is_completed === true, terminal: terminalSummaryFromRpc(completion) };
    }

    const file = formData.get('file') as File | null;
    if (!file) {
      return { processed: 0, applied: 0, skipped: 0, failed: 0, isCompleted: false, error: 'Arquivo não enviado.' };
    }

    const arrayBuffer = await file.arrayBuffer();
    const currentFileHash = await calculateFileHash(arrayBuffer);

    if (!job.file_hash || currentFileHash !== job.file_hash) {
      return {
        processed: 0,
        applied: 0,
        skipped: 0,
        failed: 0,
        isCompleted: false,
        error: 'O arquivo enviado não corresponde ao arquivo aprovado na prévia.',
      };
    }

    const finalize = async (message: string | null = null) => {
      const { data, error } = await supabase.rpc('finalize_product_update_job_v2', {
        p_job_id: jobId, p_error: message,
      });
      if (error) throw new Error(`Falha na consolidação do job: ${error.message}`);
      return terminalSummaryFromRpc(data);
    };

    const workbook = XLSX.read(new Uint8Array(arrayBuffer), {
      type: 'array',
      dense: true,
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
      cellDates: true,
    });
    const worksheet = workbook.Sheets[config.sheetName || workbook.SheetNames[0]];
    const rawData: Record<string, any>[] = XLSX.utils.sheet_to_json(worksheet, { defval: '', raw: false });

    const eligibleRawData = filterSpreadsheetRowsByBrand(rawData, config.brandScope, (config.identifier as any).mappings);

    const chunkData = eligibleRawData.slice(chunkRowIndex, chunkRowIndex + chunkSize);
    if (chunkData.length === 0) throw new Error('Lote vazio ou fora da planilha.');
    const chunkEnd = chunkRowIndex + chunkData.length;
    const { error: reservationError } = await supabase.rpc('begin_product_update_chunk_v2', {
      p_job_id: jobId, p_start: chunkRowIndex, p_end: chunkEnd, p_total: eligibleRawData.length,
    });
    if (reservationError) throw new Error(reservationError.message);
    finalizeOnError = finalize;

    const { spreadsheetColumn, dbField, normalizations } = extractIdentifierConfig(config.identifier);
    const selectColumns = getDynamicProductSelectColumns(config.actions);

    const duplicateGroups = duplicateIdentifierGroups(eligibleRawData, config, spreadsheetColumn, normalizations);
    const rawSearchValues = chunkData.map((row) => row[spreadsheetColumn]);
    // Validate duplicates anywhere in the file before the first product write.
    if (chunkRowIndex === 0) {
      for (const indices of duplicateGroups.values()) rawSearchValues.push(eligibleRawData[indices[0]][spreadsheetColumn]);
    }
    const productsList = await fetchProductsByBatches(
      queryClient,
      dbField,
      rawSearchValues,
      selectColumns,
      config,
      normalizations
    );

    const scopedProducts = filterProductsBySecureScope(productsList, config);

    const lookupMap = buildLookupMap(
      scopedProducts,
      dbField,
      normalizations
    );

    const duplicatePlan = planDuplicateOperations(eligibleRawData, duplicateGroups, lookupMap, config);
    let skippedRows = 0;
    let noChangeCount = 0;
    const auditRows: Record<string, any>[] = [];
    const operationKeys = new Set<string>();
    const rpcRows: { job_item_id: string }[] = [];

    for (let idx = 0; idx < chunkData.length; idx++) {
      const row = chunkData[idx];
      const actualRowIndex = chunkRowIndex + idx + 1;

      let passFilter = true;
      if (config.filters && config.filters.conditions && config.filters.conditions.length > 0) {
        const results = config.filters.conditions.map((cond) => evaluateFilterCondition(row[cond.column], cond.operator, cond.value));
        passFilter = config.filters.connective === 'OR' ? results.some(Boolean) : results.every(Boolean);
      }

      if (!passFilter) {
        skippedRows++;
        continue;
      }

      const rawVal = row[spreadsheetColumn];
      const normVal = applyStringNormalizations(rawVal, normalizations);

      if (!normVal) {
        skippedRows++;
        continue;
      }

      const allMatchedProds = lookupMap.get(normVal) || [];

      let matchedProds = allMatchedProds;
      if (config.userScope?.mode === 'specific' && Array.isArray(config.userScope.targetUserIds) && config.userScope.targetUserIds.length > 0) {
        matchedProds = allMatchedProds.filter((p) => config.userScope!.targetUserIds!.includes(p.user_id));
      }

      if (matchedProds.length === 0) {
        skippedRows++;
        continue;
      }

      for (const matchedProd of matchedProds) {
        for (const act of config.actions) {
          const fieldDef = getFieldDefinition(act.targetLayer, act.targetField);
          if (!fieldDef) continue;

          const canonicalRow = duplicatePlan.firstRows.get(`${matchedProd.id}:${fieldDef.column}`);
          if (canonicalRow !== undefined && canonicalRow !== actualRowIndex) continue;
          const currentDbVal = matchedProd[fieldDef.column as keyof typeof matchedProd];
          const valFromSpreadsheet = act.valueSource === 'fixed'
            ? act.fixedValue
            : (act.sourceColumn ? row[act.sourceColumn] : undefined);
          const newVal = computeStructuredOperation(currentDbVal, valFromSpreadsheet, act.operation, fieldDef.type);

          if (newVal === IGNORE_FIELD || newVal === 'INVALID_VALUE' || areValuesEqual(currentDbVal, newVal, fieldDef.type)) {
            noChangeCount++;
            continue;
          }

          const operationKey = `${jobId}:${matchedProd.id}:${fieldDef.column}`;
          if (operationKeys.has(operationKey)) throw new Error('Operação duplicada inesperada na preparação do lote.');
          operationKeys.add(operationKey);
          auditRows.push({
            job_id: jobId,
            row_number: actualRowIndex,
            product_id: matchedProd.id,
            security_version: 2,
            operation_key: operationKey,
            company_id: matchedProd.company_id ?? null,
            organization_id: matchedProd.organization_id ?? null,
            brand_snapshot: matchedProd.brand ?? null,
            user_id: matchedProd.user_id ?? null,
            target_layer: act.targetLayer,
            target_table: fieldDef.table,
            target_record_id: matchedProd.id,
            target_field: fieldDef.column,
            old_value: currentDbVal as any,
            new_value: newVal as any,
            action_type: act.operation,
            status: 'pending',
          });
        }
      }
    }

    // Keep one immutable audit item per product/field; do not bypass the V2
    // unique index or insertion trigger. A uniqueness error remains fatal.
    const AUDIT_BATCH_SIZE = 200;
    for (let offset = 0; offset < auditRows.length; offset += AUDIT_BATCH_SIZE) {
      const batch = auditRows.slice(offset, offset + AUDIT_BATCH_SIZE);
      const { data: inserted, error: insertError } = await queryClient
        .from('product_update_job_items').insert(batch).select('id');
      if (insertError || !inserted || inserted.length !== batch.length) {
        throw new Error(insertError?.message || 'Auditoria incompleta; nenhuma nova RPC será iniciada neste lote.');
      }
      for (const item of inserted) rpcRows.push({ job_item_id: item.id });
    }

    const RPC_BATCH_SIZE = 200;
    for (let offset = 0; offset < rpcRows.length; offset += RPC_BATCH_SIZE) {
      const { data: rpcResult, error: rpcError } = await supabase.rpc('apply_product_update_batch', {
        p_job_id: jobId,
        p_rows: rpcRows.slice(offset, offset + RPC_BATCH_SIZE),
      });
      if (rpcError) throw new Error(rpcError.message);
      appliedInChunk += rpcResult?.applied || 0;
      skippedInChunk += rpcResult?.unchanged || 0;
      failedInChunk += (rpcResult?.conflicts || 0) + (rpcResult?.failed || 0);
    }
    skippedInChunk += skippedRows + noChangeCount;
    const { data: completion, error: completionError } = await supabase.rpc('complete_product_update_chunk_v2', {
      p_job_id: jobId, p_start: chunkRowIndex, p_end: chunkEnd,
    });
    if (completionError) throw new Error(completionError.message);
    finalizeOnError = undefined;
    return { processed: chunkData.length, applied: appliedInChunk, skipped: skippedInChunk, failed: failedInChunk,
      isCompleted: completion?.is_completed === true, terminal: terminalSummaryFromRpc(completion) };
  } catch (err: any) {
    console.error('Erro em processBatchChunkAction:', err);
    let message = err.message || 'Erro no lote.';
    let terminal: ProductUpdateTerminalSummary | undefined;
    if (finalizeOnError) {
      try { terminal = await finalizeOnError(message); }
      catch (finalizeError: any) { message += `; ${finalizeError.message || 'Consolidação não confirmada'}`; }
    }
    return { processed: 0, applied: appliedInChunk, skipped: skippedInChunk, failed: failedInChunk,
      isCompleted: false, terminal, error: message };
  }
}

export async function rollbackJobAction(jobId: string): Promise<{ success: boolean; rolledBack: number; conflicts: number; errors: string[] }> {
  try {
    const { userId, supabase, profile, isMaster } = await requireProductUpdateAccess();

    const { data: job } = await supabase.from('product_update_jobs').select('*').eq('id', jobId).single();
    if (!job) return { success: false, rolledBack: 0, conflicts: 0, errors: ['Job não encontrado.'] };
    if (job.created_by !== userId || job.security_version !== 2) {
      return { success: false, rolledBack: 0, conflicts: 0, errors: ['Job legado ou de outro operador: revisão obrigatória.'] };
    }

    const config: EngineConfiguration = job.configuration as any;
    validateCompanyAdminScope(profile, config.scope);
    validateSecureGlobalConfiguration(config);

    const isGlobalScope = ['PLATFORM_GLOBAL', 'GLOBAL'].includes(config.scope?.type || 'GLOBAL');
    const queryClient = isMaster && isGlobalScope ? createAdminClient() : supabase;

    let rolledBack = 0;
    let conflicts = 0;
    const errors: string[] = [];
    const BATCH_SIZE = 200;
    // A cada lote, os itens processados saem do filtro; nao usar offset.
    for (;;) {
      const { data: items, error: itemsError } = await queryClient
        .from('product_update_job_items').select('id')
        .eq('job_id', jobId).eq('status', 'applied').is('rollback_status', null)
        .order('id', { ascending: true }).limit(BATCH_SIZE);
      if (itemsError) { errors.push(itemsError.message); break; }
      if (!items?.length) break;
      const { data: rpcResult, error: rpcError } = await supabase.rpc('rollback_product_update_batch', {
        p_job_id: jobId, p_item_ids: items.map((i: any) => i.id),
      });
      if (rpcError) { errors.push(rpcError.message); break; }
      rolledBack += rpcResult?.restored || 0;
      conflicts += rpcResult?.conflicts || 0;
      const failed = rpcResult?.failed || 0;
      if (failed) errors.push(`${failed} itens falharam no rollback.`);
      if (!(rpcResult?.restored || rpcResult?.conflicts || failed || rpcResult?.already_processed)) {
        errors.push('Rollback sem avanço; consulte o histórico.'); break;
      }
    }
    const { data: finalJob, error: finalError } = await supabase.from('product_update_jobs')
      .select('status, rollback_conflicts, rollback_failed').eq('id', jobId).single();
    if (finalError) errors.push(finalError.message);
    if (finalJob?.status !== 'rolled_back' && !errors.length) errors.push('Rollback não concluído integralmente; consulte o histórico.');
    return { success: errors.length === 0 && conflicts === 0, rolledBack, conflicts, errors };
  } catch (err: any) {
    return { success: false, rolledBack: 0, conflicts: 0, errors: [err.message || 'Erro ao executar rollback.'] };
  }
}

export async function getJobsHistoryAction(): Promise<{ success: boolean; jobs?: any[]; error?: string }> {
  try {
    const { supabase } = await requireProductUpdateAdmin();

    const { data: jobs, error } = await supabase
      .from('product_update_jobs')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) return { success: false, error: error.message };

    return { success: true, jobs: jobs || [] };
  } catch (err: any) {
    return { success: false, error: err.message || 'Erro ao listar histórico.' };
  }
}

// Lightweight read-only endpoint used by the independent HTTP polling route.
export async function getOwnedJobProgressAction(jobId: string): Promise<OwnedJobProgress | null> {
  try {
    const { supabase, userId } = await requireProductUpdateMaster();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) return null;
    const base = 'status,total_rows,expected_rows,next_row_index,active_chunk_end,changed_rows,unchanged_rows,failed_rows,conflict_rows,created_at,started_at,completed_at,active_worker_ms,error_message';
    const controls = resumeProductUpdateEnabled();
    const fields = backgroundProductUpdateEnabled() ? `${base},execution_mode,worker_revision,worker_last_progress_at,worker_attempts,worker_resume_count,worker_paused,worker_next_attempt_at,worker_last_error` : base;
    const { data, error } = await supabase.from('product_update_jobs').select(fields)
      .eq('id', jobId).eq('created_by', userId).eq('security_version', 2).maybeSingle();
    if (error || !data) return null;
    return { ...(data as unknown as OwnedJobProgress), worker_controls_enabled: controls, observed_at: Date.now() };
  } catch {
    return null;
  }
}

export async function resumeOwnedProductUpdateAction(jobId: string): Promise<{ success: boolean; error?: string; warning?: string }> {
  try {
    if (!resumeProductUpdateEnabled()) throw new Error('Retomada desativada.');
    const { userId } = await requireProductUpdateMaster();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) throw new Error('Job inválido.');
    const { data, error } = await createAdminClient().rpc('resume_product_update_background_job', { p_job_id: jobId, p_owner_id: userId });
    if (error || !data?.jobId) throw new Error(error?.message || 'Retomada não confirmada.');
    try { await dispatchProductUpdate(data.jobId, data.revision); }
    catch { return { success: true, warning: 'Retomada registrada. O envio não foi confirmado; a recuperação automática verificará o job.' }; }
    return { success: true };
  } catch (error) { return { success: false, error: error instanceof Error ? error.message : 'Falha na retomada.' }; }
}

export async function terminateOwnedProductUpdateAction(jobId: string, confirmation: string): Promise<{ success: boolean; error?: string }> {
  try {
    if (!resumeProductUpdateEnabled()) throw new Error('Controle de execução desativado.');
    const { userId } = await requireProductUpdateMaster();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) throw new Error('Job inválido.');
    const { error } = await createAdminClient().rpc('terminate_product_update_background_job', {
      p_job_id: jobId, p_owner_id: userId, p_confirmation: confirmation,
    });
    if (error) throw new Error(error.message);
    return { success: true };
  } catch (error) { return { success: false, error: error instanceof Error ? error.message : 'Falha no encerramento.' }; }
}

// REC-10: a bounded, owner-scoped list for the read-only monitor.
export async function listOwnedProductUpdateJobsAction(): Promise<{ jobs: Array<OwnedJobProgress & { id: string; file_name: string; created_at: string }>; error?: string }> {
  try {
    const { supabase, userId } = await requireProductUpdateMaster();
    const { data, error } = await supabase.from('product_update_jobs')
      .select('id, file_name, created_at, status, total_rows, expected_rows, next_row_index, active_chunk_end, changed_rows, unchanged_rows, failed_rows, conflict_rows, started_at, completed_at, error_message')
      .eq('created_by', userId).eq('security_version', 2)
      .order('created_at', { ascending: false }).limit(50);
    if (error) return { jobs: [], error: 'Não foi possível consultar os jobs.' };
    return { jobs: (data || []) as Array<OwnedJobProgress & { id: string; file_name: string; created_at: string }> };
  } catch {
    return { jobs: [], error: 'Acesso ao monitor indisponível.' };
  }
}

export async function getJobDetailsAction(jobId: string): Promise<{ success: boolean; job?: any; items?: any[]; error?: string }> {
  try {
    const { supabase } = await requireProductUpdateAdmin();

    const { data: job, error: jobErr } = await supabase
      .from('product_update_jobs')
      .select('*')
      .eq('id', jobId)
      .single();

    if (jobErr || !job) return { success: false, error: jobErr?.message || 'Job não encontrado.' };

    const { data: items, error: itemsErr } = await supabase
      .from('product_update_job_items')
      .select('*, products(reference_code, name, brand, colecao)')
      .eq('job_id', jobId)
      .order('row_number', { ascending: true });

    if (itemsErr) return { success: false, error: itemsErr.message };

    return { success: true, job, items: items || [] };
  } catch (err: any) {
    return { success: false, error: err.message || 'Erro ao carregar detalhes do job.' };
  }
}

export async function getExecutiveDashboardStatsAction(): Promise<{
  success: boolean;
  kpis?: {
    totalProducts: number;
    activeProducts: number;
    inactiveProducts: number;
    averagePrice: number;
    totalStockQuantity: number;
    totalJobsExecuted: number;
    completedJobs: number;
    rolledBackJobs: number;
    recentJobs: any[];
  };
  error?: string;
}> {
  try {
    const { supabase } = await requireProductUpdateAdmin();

    const { data: prods } = await supabase
      .from('products')
      .select('id, is_active, price, stock');

    const products = prods || [];
    const totalProducts = products.length;
    const activeProducts = products.filter((p: any) => p.is_active !== false).length;
    const inactiveProducts = totalProducts - activeProducts;

    const prices = products.map((p: any) => Number(p.price) || 0).filter((p: number) => p > 0);
    const averagePrice = prices.length > 0 ? prices.reduce((a: number, b: number) => a + b, 0) / prices.length : 0;
    const totalStockQuantity = products.reduce((acc: number, p: any) => acc + (Number(p.stock) || 0), 0);

    const { data: jobs } = await supabase
      .from('product_update_jobs')
      .select('*')
      .order('created_at', { ascending: false });

    const allJobs = jobs || [];
    const totalJobsExecuted = allJobs.length;
    const completedJobs = allJobs.filter((j: any) => j.status === 'completed').length;
    const rolledBackJobs = allJobs.filter((j: any) => j.status === 'rolled_back' || j.status === 'partially_rolled_back').length;

    return {
      success: true,
      kpis: {
        totalProducts,
        activeProducts,
        inactiveProducts,
        averagePrice,
        totalStockQuantity,
        totalJobsExecuted,
        completedJobs,
        rolledBackJobs,
        recentJobs: allJobs.slice(0, 5),
      },
    };
  } catch (err: any) {
    return { success: false, error: err.message || 'Erro ao carregar estatísticas do dashboard.' };
  }
}

export async function getJobFailuresAction(jobId: string): Promise<{
  rowNumber: number;
  productId: string;
  targetField: string;
  oldValue: any;
  newValue: any;
  errorMessage: string;
  status: string;
}[]> {
  try {
    const { supabase } = await requireProductUpdateAccess();
    const { data, error } = await supabase
      .from('product_update_job_items')
      .select('row_number, product_id, target_field, old_value, new_value, error_message, status')
      .eq('job_id', jobId)
      .in('status', ['failed', 'conflict'])
      .order('row_number', { ascending: true })
      .limit(100);

    if (error || !data) return [];
    return data.map((item: any) => ({
      rowNumber: item.row_number,
      productId: item.product_id,
      targetField: item.target_field,
      oldValue: item.old_value,
      newValue: item.new_value,
      errorMessage: item.error_message || (item.status === 'conflict' ? 'Conflito de concorrência com o valor atual do banco' : 'Falha ao aplicar atualização'),
      status: item.status,
    }));
  } catch (err) {
    console.error('Erro em getJobFailuresAction:', err);
    return [];
  }
}


// REC-13: parse once, resolve each row to at most one explicitly selected
// canonical brand, scan each candidate brand once, and seal independent V2 plans.
export async function previewMultiBrandAction(formData: FormData, configJsonStr: string, requestedMappings: BrandMapping[]): Promise<MultiBrandPreviewResult> {
  let importId: string | undefined;
  let ownerId: string | undefined;
  try {
    if (!multiBrandProductUpdateEnabled()) throw new Error('Processamento de múltiplas marcas desativado.');
    const { userId, profile } = await requireProductUpdateMaster();
    ownerId = userId;
    const base: EngineConfiguration = JSON.parse(configJsonStr);
    if (!Array.isArray(base.actions) || base.actions.some(a => a.targetField === 'brand')) throw new Error('Alteração da marca não é permitida em uma importação múltipla.');
    const file = formData.get('file') as File | null;
    if (!file) throw new Error('Arquivo ausente.');
    const buffer = await file.arrayBuffer();
    const fileHash = await calculateFileHash(buffer);
    const workbook = XLSX.read(new Uint8Array(buffer), { type: 'array', dense: true, cellFormula: false, cellHTML: false, cellStyles: false, cellDates: true });
    const sheetName = base.sheetName || workbook.SheetNames[0];
    if (!workbook.SheetNames.includes(sheetName)) throw new Error('Aba inválida.');
    const rows = XLSX.utils.sheet_to_json<Record<string, any>>(workbook.Sheets[sheetName], { defval: '', raw: false });
    if (!rows.length || rows.length > 100000) throw new Error('Aba vazia ou acima de 100 mil linhas. Divida a importação.');
    const { spreadsheetColumn, dbField, normalizations } = extractIdentifierConfig(base.identifier);
    if (!Object.prototype.hasOwnProperty.call(rows[0], spreadsheetColumn)) throw new Error('Coluna identificadora inexistente.');
    const sourceColumn = base.brandScope?.spreadsheetBrandColumn || null;
    const recognized = Object.keys(rows[0]).filter(key => /^(marca|brand|fabricante|marca do produto)$/i.test(key.trim()));
    if ((sourceColumn && !recognized.includes(sourceColumn)) || (!sourceColumn && recognized.length)) throw new Error('Confirme uma coluna de marca da planilha.');
    const sourceValues = new Set(rows.map(r => sourceColumn ? normalizeBrandLabel(r[sourceColumn]) : null));
    if (!Array.isArray(requestedMappings) || !requestedMappings.length || requestedMappings.length > 100) throw new Error('Selecione as marcas (máximo de 100 rótulos de origem).');
    const mappings: BrandMapping[] = [];
    const seenSources = new Set<string | null>();
    const brands = new Set<string>();
    for (const mapping of requestedMappings) {
      if (!mapping || (mapping.sourceValue !== null && typeof mapping.sourceValue !== 'string') || !Array.isArray(mapping.destinationBrands)) throw new Error('Mapeamento inválido.');
      const source = sourceColumn ? normalizeBrandLabel(mapping.sourceValue) : null;
      if (sourceColumn ? !source || !sourceValues.has(source) : mapping.sourceValue !== null) throw new Error('Identificação de origem inválida.');
      if (seenSources.has(source)) throw new Error('Identificação de origem repetida.');
      seenSources.add(source);
      if (!mapping.destinationBrands.length || mapping.destinationBrands.length > 50 || mapping.destinationBrands.some(b => typeof b !== 'string' || !b.trim() || b.length > 128)) throw new Error('Marcas de destino inválidas.');
      const destinations = [...new Set(mapping.destinationBrands.map(normalizeBrandLabel))];
      destinations.forEach(b => brands.add(b));
      mappings.push({ sourceValue: source, destinationBrands: destinations });
    }
    if (!brands.size || brands.size > 50) throw new Error('Selecione até 50 marcas por importação.');
    const makeConfig = (brand: string): EngineConfiguration => ({ ...base, sheetName, brandScope: {
      mode: 'specific', selectedBrandName: brand, ...(sourceColumn ? { spreadsheetBrandColumn: sourceColumn } : {}),
    } });
    for (const brand of brands) { const config = makeConfig(brand); validateCompanyAdminScope(profile, config.scope); validateSecureGlobalConfiguration(config); }
    await assertEligibleSelectedOwners(userId, base, [...brands]);
    const bySource = new Map(mappings.map(m => [m.sourceValue, m.destinationBrands]));
    const referencesByBrand = new Map<string, Set<string>>([...brands].map(b => [b, new Set<string>()]));
    const partitionRows = rows.map((row, i) => {
      const sourceValue = sourceColumn ? normalizeBrandLabel(row[sourceColumn]) : null;
      const value = String(row[spreadsheetColumn] ?? '');
      for (const brand of bySource.get(sourceValue) || []) referencesByBrand.get(brand)!.add(value);
      return { sourceValue, key: applyStringNormalizations(value, normalizations), originalRow: Number.isInteger(row.__rowNum__) ? row.__rowNum__ + 1 : i + 2 };
    });
    const admin = createAdminClient();
    const productsByBrand = new Map<string, any[]>();
    const keysByBrand = new Map<string, Set<string>>();
    let candidateCount = 0;
    for (const brand of brands) {
      const config = makeConfig(brand);
      // Brand inference must not depend on which users are selected for writes.
      // The actual per-brand preview reapplies the approved user/org scope.
      const inferenceConfig: EngineConfiguration = { ...config, scope: { type: 'PLATFORM_GLOBAL' }, userScope: { mode: 'all' } };
      const found = await fetchProductsByBatches(admin, dbField, [...referencesByBrand.get(brand)!], getDynamicProductSelectColumns(config.actions), inferenceConfig, normalizations);
      const exact = filterProductsByBrandScope(found, config.brandScope);
      candidateCount += exact.length;
      if (candidateCount > 500000) throw new Error('Mais de 500 mil candidatos; divida a importação.');
      productsByBrand.set(brand, exact);
      keysByBrand.set(brand, new Set(exact.map(p => applyStringNormalizations(p[dbField], normalizations)).filter(Boolean)));
    }
    const partition = partitionMultiBrandRows(partitionRows, mappings, keysByBrand, !!sourceColumn);
    // Ambiguous rows are reported, not sealed or eligible for execution.
    const persist = partition.summary.ambiguousRows === 0 && partition.summary.eligibleRows > 0;
    if (persist) {
      const { data, error } = await admin.from('product_update_imports').insert({ owner_id: userId, file_name: file.name, file_hash: fileHash,
        sheet_name: sheetName, configuration: { base, mappings }, summary: partition.summary, expected_members: brands.size }).select('id').single();
      if (error || !data) throw new Error(error?.message || 'Não foi possível criar a importação.');
      importId = data.id;
    }
    const members: MultiBrandMemberPreview[] = [];
    let totalOperations = 0;
    for (const brand of [...brands].sort()) {
      const indices = partition.groups.get(brand) || [];
      const member: MultiBrandMemberPreview = { brand, eligibleRows: indices.length, matchedRows: 0, matchedProducts: 0,
        changedProducts: 0, changedFields: 0, notFoundRows: 0, invalidRows: 0, consolidatedOperations: 0 };
      let planId: string | null = null;
      if (indices.length) {
        const assignedKeys = new Set(indices.map(i => partitionRows[i].key).filter(Boolean));
        const products = (productsByBrand.get(brand) || []).filter(p => assignedKeys.has(applyStringNormalizations(p[dbField], normalizations)));
        const preview = await previewEngineInternal(formData, JSON.stringify(makeConfig(brand)), {
          fileHash, sheetName, rawData: rows, eligibleRows: indices.map(i => rows[i]), products, importId, persistPlan: persist,
        });
        if (preview.error) throw new Error(`${brand}: ${preview.error}`);
        Object.assign(member, { matchedRows: preview.matchedRows, matchedProducts: preview.matchedProducts || 0,
          changedProducts: preview.changedProducts || 0, changedFields: preview.changedFields || 0, notFoundRows: preview.notFoundRows,
          invalidRows: preview.invalidRows || 0, consolidatedOperations: preview.consolidatedOperations || 0,
          sampleDetails: preview.sampleDetails.slice(0, 5).map(detail => ({ ...detail, rowNumber: partitionRows[indices[detail.rowNumber - 1]]?.originalRow ?? detail.rowNumber })),
        });
        planId = preview.planId || null;
      }
      totalOperations += member.changedFields;
      if (totalOperations > 250000) throw new Error('Mais de 250 mil operações na importação; divida o arquivo.');
      members.push(member);
      if (importId) {
        const { sampleDetails: _samples, ...metrics } = member;
        const { error } = await admin.from('product_update_import_members').insert({ import_id: importId, brand,
          eligible_rows: member.eligibleRows, plan_id: planId, preview: metrics });
        if (error) throw new Error(error.message);
      }
    }
    if (importId) {
      if (totalOperations > 0) {
        const { error } = await admin.rpc('seal_product_update_import', { p_import_id: importId, p_owner_id: userId });
        if (error) throw new Error(error.message);
      } else {
        await admin.rpc('abort_product_update_import', { p_import_id: importId, p_owner_id: userId, p_error: 'Nenhuma alteração elegível' });
        importId = undefined;
      }
    }
    return { importId, fileHash, summary: partition.summary, samples: partition.samples, members };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Falha no preview de múltiplas marcas.';
    if (importId && ownerId) {
      try { await createAdminClient().rpc('abort_product_update_import', { p_import_id: importId, p_owner_id: ownerId, p_error: message }); } catch { /* Unapproved group remains unusable. */ }
    }
    return { members: [], error: message };
  }
}

export async function createMultiBrandJobsAction(importId: string, fileHash: string, confirmation: string): Promise<{ importId?: string; warning?: string; error?: string }> {
  try {
    if (!multiBrandProductUpdateEnabled()) throw new Error('Processamento de múltiplas marcas desativado.');
    const { userId } = await requireProductUpdateMaster();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(importId) || !/^[0-9a-f]{64}$/.test(fileHash)) throw new Error('Importação inválida.');
    const { data, error } = await createAdminClient().rpc('claim_product_update_import', { p_import_id: importId, p_owner_id: userId, p_file_hash: fileHash, p_confirmation: confirmation });
    if (error || !data?.importId || !Array.isArray(data.jobs)) throw new Error(error?.message || 'Aprovação não confirmada.');
    let dispatchFailures = 0;
    // Each child is durable before any event is sent. Recovery covers failed sends.
    const pending = (data.jobs as { jobId: string; revision: number; status: string }[]).filter(job => ['pending', 'processing'].includes(job.status));
    try { await dispatchProductUpdates(pending); } catch { dispatchFailures = pending.length; }
    return { importId: data.importId, warning: dispatchFailures ? `${dispatchFailures} despachos não confirmados; os jobs foram salvos e serão verificados pela recuperação.` : undefined };
  } catch (error) { return { error: error instanceof Error ? error.message : 'Falha ao aprovar a importação.' }; }
}

export async function listOwnedProductUpdateImportsAction(): Promise<{ imports: { id: string; file_name: string; created_at: string; status: string }[]; error?: string }> {
  try {
    const { userId } = await requireProductUpdateMaster();
    if (!multiBrandProductUpdateEnabled()) return { imports: [] };
    const { data, error } = await createAdminClient().from('product_update_imports').select('id,file_name,created_at,status')
      .eq('owner_id', userId).eq('status', 'claimed').order('created_at', { ascending: false }).limit(30);
    if (error) throw new Error(error.message);
    return { imports: data || [] };
  } catch { return { imports: [], error: 'Importações indisponíveis.' }; }
}

export async function getOwnedProductUpdateImportAction(importId: string): Promise<MultiBrandImportProgress | null> {
  try {
    const { userId } = await requireProductUpdateMaster();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(importId)) return null;
    const admin = createAdminClient();
    const { data: group, error: groupError } = await admin.from('product_update_imports').select('id,file_name,created_at,status,summary').eq('id', importId).eq('owner_id', userId).eq('status', 'claimed').maybeSingle();
    if (groupError || !group) return null;
    const { data: members, error: memberError } = await admin.from('product_update_import_members').select('brand,eligible_rows,plan_id,preview').eq('import_id', importId).order('brand');
    if (memberError || !members) return null;
    const { data: plans, error: planError } = await admin.from('product_update_plans').select('id,job_id').eq('import_id', importId).eq('owner_id', userId);
    if (planError || !plans || plans.length !== members.filter(m => m.plan_id !== null).length ||
        members.some(m => m.plan_id && !plans.some(p => p.id === m.plan_id && typeof p.job_id === 'string'))) return null;
    const jobIds = plans.map(p => p.job_id).filter((id): id is string => typeof id === 'string');
    if (!jobIds.length) return null;
    const { data: jobs, error: jobError } = await admin.from('product_update_jobs').select('id,status,total_rows,expected_rows,next_row_index,active_chunk_end,changed_rows,unchanged_rows,failed_rows,conflict_rows,created_at,started_at,completed_at,active_worker_ms,error_message,execution_mode,worker_revision,worker_last_progress_at,worker_attempts,worker_resume_count,worker_paused,worker_next_attempt_at,worker_last_error')
      .in('id', jobIds).eq('created_by', userId).eq('security_version', 2).eq('execution_mode', 'background');
    if (jobError || !jobs || jobs.length !== jobIds.length) return null;
    const planJobs = new Map(plans.map(p => [p.id, p.job_id]));
    const observedAt = Date.now();
    const progressByJob = new Map(jobs.map(j => [j.id, { ...j, observed_at: observedAt } as OwnedJobProgress]));
    return { id: group.id, fileName: group.file_name, createdAt: group.created_at, status: group.status, summary: group.summary,
      members: members.map(m => {
        const jobId = m.plan_id ? planJobs.get(m.plan_id) || null : null;
        return { ...m.preview as MultiBrandMemberPreview, brand: m.brand, eligibleRows: m.eligible_rows, jobId, progress: jobId ? progressByJob.get(jobId) || null : null };
      }) };
  } catch { return null; }
}
