/** REC-13: a row belongs to at most one canonical brand. No filename inference. */
export interface BrandMapping {
  sourceValue: string | null;
  destinationBrands: string[];
}
export interface BrandPartitionRow {
  sourceValue: string | null;
  key: string;
  originalRow: number;
}
export interface BrandPartitionSummary {
  totalRows: number;
  eligibleRows: number;
  missingSourceRows: number;
  unselectedRows: number;
  unresolvedRows: number;
  ambiguousRows: number;
}
export interface UnassignedBrandRow {
  row: number;
  sourceValue: string | null;
  key: string;
  reason: 'missing_source' | 'no_match' | 'ambiguous';
  candidates: string[];
}
export const normalizeBrandLabel = (value: unknown): string => String(value ?? '').trim().toUpperCase();

export function partitionMultiBrandRows(
  rows: readonly BrandPartitionRow[], mappings: readonly BrandMapping[],
  availableKeys: ReadonlyMap<string, ReadonlySet<string>>, hasSourceColumn: boolean
): { groups: Map<string, number[]>; summary: BrandPartitionSummary; samples: UnassignedBrandRow[] } {
  const bySource = new Map<string | null, string[]>();
  const groups = new Map<string, number[]>();
  for (const mapping of mappings) {
    const source = mapping.sourceValue === null ? null : normalizeBrandLabel(mapping.sourceValue);
    if (bySource.has(source)) throw new Error('Identificação de origem repetida.');
    const brands = [...new Set(mapping.destinationBrands.map(normalizeBrandLabel).filter(Boolean))];
    if (!brands.length) throw new Error('Selecione uma marca de destino.');
    bySource.set(source, brands);
    for (const brand of brands) if (!groups.has(brand)) groups.set(brand, []);
  }
  const summary: BrandPartitionSummary = { totalRows: rows.length, eligibleRows: 0, missingSourceRows: 0, unselectedRows: 0, unresolvedRows: 0, ambiguousRows: 0 };
  const samples: UnassignedBrandRow[] = [];
  const addSample = (row: BrandPartitionRow, reason: UnassignedBrandRow['reason'], candidates: string[]) => {
    if (samples.length < 50) samples.push({ row: row.originalRow, sourceValue: row.sourceValue, key: row.key, reason, candidates });
  };
  rows.forEach((row, index) => {
    const source = hasSourceColumn ? normalizeBrandLabel(row.sourceValue) : null;
    if (hasSourceColumn && !source) { summary.missingSourceRows++; addSample(row, 'missing_source', []); return; }
    const brands = bySource.get(source);
    if (!brands) { summary.unselectedRows++; return; }
    // A single explicit mapping is authoritative for the source label. The
    // ordinary preview still reports missing/invalid product identifiers.
    const matches = brands.length === 1 ? brands : brands.filter(brand => row.key && availableKeys.get(brand)?.has(row.key));
    if (matches.length === 0) { summary.unresolvedRows++; addSample(row, 'no_match', brands); return; }
    if (matches.length > 1) { summary.ambiguousRows++; addSample(row, 'ambiguous', matches); return; }
    groups.get(matches[0])!.push(index);
    summary.eligibleRows++;
  });
  return { groups, summary, samples };
}
