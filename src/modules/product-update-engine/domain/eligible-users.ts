export interface EligibleCatalogOwner {
  id: string;
  full_name: string;
  email: string;
  brands: { brand: string; count: number }[];
  totalProducts: number;
}
export interface CatalogOwnerCountRow {
  id: string;
  full_name?: string | null;
  email?: string | null;
  brand: string;
  product_count: number;
}
/** Exact canonical matching is supplied by the existing engine normalizer. */
export function mergeEligibleCatalogOwners(rows: CatalogOwnerCountRow[], brands: string[], normalize: (brand: string) => string): EligibleCatalogOwner[] {
  const allowed = new Map(brands.map(brand => [normalize(brand), brand]));
  const owners = new Map<string, EligibleCatalogOwner>();
  for (const row of rows) {
    const brand = allowed.get(normalize(row.brand));
    if (brand === undefined) continue;
    if (!Number.isSafeInteger(row.product_count) || row.product_count <= 0) throw new Error('Contagem de catálogo inválida.');
    let owner = owners.get(row.id);
    if (!owner) { owner = {id: row.id, full_name: row.full_name || '', email: row.email || '', brands: [], totalProducts: 0}; owners.set(row.id, owner); }
    const existing = owner.brands.find(b => b.brand === brand);
    if (existing) existing.count += row.product_count;
    else owner.brands.push({brand, count:row.product_count});
    owner.totalProducts += row.product_count;
  }
  return [...owners.values()].map(owner => ({...owner, brands:owner.brands.sort((a,b) => a.brand.localeCompare(b.brand))})).sort((a,b) => (a.full_name || a.email).localeCompare(b.full_name || b.email) || a.id.localeCompare(b.id));
}
export function retainEligibleCatalogOwners(ids: string[], owners: EligibleCatalogOwner[]): string[] {
  const eligible = new Set(owners.map(owner => owner.id));
  return [...new Set(ids)].filter(id => eligible.has(id));
}
