import {mergeEligibleCatalogOwners, retainEligibleCatalogOwners} from '../src/modules/product-update-engine/domain/eligible-users';
const norm = (b:string) => b.trim().toUpperCase();
const row = (id:string, brand:string, product_count:number) => ({id, brand, product_count,full_name:id,email:`${id}@test.invalid`});
describe('REC-16 eligible catalog owners', () => {
  it('uses exact canonical destination, not substring, and combines stored labels', () => {
    expect(mergeEligibleCatalogOwners([row('a',' BOSS ',2),row('a','boss',3),row('b','HUGO BOSS',9)],['BOSS'],norm)).toEqual([{id:'a',full_name:'a',email:'a@test.invalid',brands:[{brand:'BOSS',count:5}],totalProducts:5}]);
  });
  it('uses union of owners, not intersection, for multiple brands', () => {
    const owners=mergeEligibleCatalogOwners([row('a','BOSS',2),row('b','LEVIS',3),row('a','LEVIS',1)],['BOSS','LEVIS'],norm);
    expect(owners.map(o=>[o.id,o.totalProducts,o.brands.length])).toEqual([['a',3,2],['b',3,1]]);
    expect(retainEligibleCatalogOwners(['a','a','b','forged'],owners)).toEqual(['a','b']);
  });
  it('returns empty without broadening scope', () => expect(mergeEligibleCatalogOwners([row('a','HUGO',1)],['BOSS'],norm)).toEqual([]));
  it('rejects invalid counts', () => expect(()=>mergeEligibleCatalogOwners([row('a','BOSS',0)],['BOSS'],norm)).toThrow());
});
