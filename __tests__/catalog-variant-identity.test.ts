import { catalogVariantKey, sameCatalogVariant } from '../src/lib/utils/catalog-variant-identity';
const base = { id: '1', user_id: 'owner', brand: 'CAROLINA HERRERA', reference_id: 'HER 0411/G/S', reference_code: 'HER 0411/G/S 807 90' };
test('preserves distinct SKU with same color and model', () => {
  expect(sameCatalogVariant(base, { ...base, id: '2', reference_code: 'HER 0411/G/S 807 JO' })).toBe(true);
});
test('rejects other models, brands and owners', () => {
  for (const change of [{reference_id:'HER 0411/S'}, {reference_id:'HER 0414/S'}, {brand:'OTHER'}, {user_id:'other'}, {is_active:false}]) {
    expect(sameCatalogVariant(base, {...base, id:'2', ...change})).toBe(false);
  }
});
test('missing or categorical models remain individual', () => {
  for (const reference_id of [null, '', 'SUNGLASSES', 'REF-DESCONHECIDA']) {
    const a = {...base, reference_id}; const b = {...a, id:'2'};
    expect(catalogVariantKey(a)).not.toBe(catalogVariantKey(b));
    expect(sameCatalogVariant(a,b)).toBe(false);
  }
});
