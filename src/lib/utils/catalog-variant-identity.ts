import { isCategoricalValue } from './reference-logic';

// A group belongs to the selected product owner, not the storefront owner.
// Never remove punctuation or infer a model from a prefix.
export function catalogVariantIdentity(p: any): string | null {
  const ref = p?.reference_id;
  const brand = typeof p?.brand === 'string' ? p.brand : p?.brand?.name;
  if (typeof ref !== 'string' || !ref.trim() || isCategoricalValue(ref) ||
      ref.trim().toUpperCase() === 'REF-DESCONHECIDA' ||
      typeof brand !== 'string' || !brand.trim() || !p?.user_id) return null;
  return JSON.stringify([p.user_id, brand, ref]);
}
export function catalogVariantKey(p: any): string {
  return catalogVariantIdentity(p) ?? JSON.stringify(['individual', p.id]);
}
export function sameCatalogVariant(a: any, b: any): boolean {
  if (!a?.id || !b?.id || b.is_active === false) return false;
  if (a.id === b.id) return true;
  const key = catalogVariantIdentity(a);
  return key !== null && key === catalogVariantIdentity(b);
}
