import { partitionMultiBrandRows, normalizeBrandLabel, type BrandPartitionRow } from '../src/modules/product-update-engine/domain/multibrand-partition';
const keys = new Map([['BOSS', new Set(['B1','SHARED'])], ['HUGO', new Set(['H1','SHARED'])]]);
const row = (sourceValue: string | null, key: string, originalRow = 2): BrandPartitionRow => ({ sourceValue, key, originalRow });
describe('REC-13 — partição exclusiva por marca', () => {
  it('não mistura marcas de nomes próximos', () => {
    const result = partitionMultiBrandRows([row('BOSS','B1'), row('HUGO','H1',3)], [{sourceValue:'BOSS',destinationBrands:['BOSS']},{sourceValue:'HUGO',destinationBrands:['HUGO']}],keys,true);
    expect(result.groups.get('BOSS')).toEqual([0]); expect(result.groups.get('HUGO')).toEqual([1]);
  });
  it('resolve rótulo genérico por correspondência única, não pelo nome do arquivo', () => {
    const result = partitionMultiBrandRows([row('CLASS BC','B1'),row('CLASS BC','H1',3)], [{sourceValue:'CLASS BC',destinationBrands:['BOSS','HUGO']}],keys,true);
    expect(result.groups.get('BOSS')).toEqual([0]); expect(result.groups.get('HUGO')).toEqual([1]); expect(result.summary.eligibleRows).toBe(2);
  });
  it('bloqueia atribuição dupla de um identificador', () => {
    const result=partitionMultiBrandRows([row('CLASS BC','SHARED')],[{sourceValue:'CLASS BC',destinationBrands:['BOSS','HUGO']}],keys,true);
    expect(result.summary.ambiguousRows).toBe(1); expect(result.summary.eligibleRows).toBe(0); expect(result.samples[0].candidates).toEqual(['BOSS','HUGO']);
  });
  it('distingue não encontrado de ambíguo', () => {
    const result=partitionMultiBrandRows([row('CLASS BC','NONE')],[{sourceValue:'CLASS BC',destinationBrands:['BOSS','HUGO']}],keys,true);
    expect(result.summary.unresolvedRows).toBe(1); expect(result.summary.ambiguousRows).toBe(0);
  });
  it('mantém linhas de origem explicitamente mapeadas para o preview comum', () => {
    const result=partitionMultiBrandRows([row('BOSS','NONE')],[{sourceValue:'BOSS',destinationBrands:['BOSS']}],keys,true);
    expect(result.summary.eligibleRows).toBe(1); expect(result.groups.get('BOSS')).toEqual([0]);
  });
  it('não processa rótulos desmarcados nem linhas vazias de marca', () => {
    const result=partitionMultiBrandRows([row('HUGO','H1'),row('','B1',3),row('BOSS','B1',4)],[{sourceValue:'BOSS',destinationBrands:['BOSS']}],keys,true);
    expect(result.summary.unselectedRows).toBe(1); expect(result.summary.missingSourceRows).toBe(1); expect(result.groups.get('BOSS')).toEqual([2]);
  });
  it('permite aba sem coluna de marca apenas com candidatos definidos', () => {
    const result=partitionMultiBrandRows([row(null,'H1'),row(null,'SHARED',3)],[{sourceValue:null,destinationBrands:['BOSS','HUGO']}],keys,false);
    expect(result.groups.get('HUGO')).toEqual([0]); expect(result.summary.ambiguousRows).toBe(1);
  });
  it('combina rótulos distintos atribuídos à mesma marca em um único grupo', () => {
    const result=partitionMultiBrandRows([row('BOSS','B1'),row('HUGO BOSS CLASS BC','B1',3)],[{sourceValue:'BOSS',destinationBrands:['BOSS']},{sourceValue:'HUGO BOSS CLASS BC',destinationBrands:['BOSS']}],keys,true);
    expect(result.groups.size).toBe(1); expect(result.groups.get('BOSS')).toEqual([0,1]);
  });
  it('normaliza caixa e espaços sem unificar BOSS e HUGO', () => {
    expect(normalizeBrandLabel(' boss ')).toBe('BOSS');
    const result=partitionMultiBrandRows([row(' boss ','B1')],[{sourceValue:'Boss',destinationBrands:[' boss ','BOSS']}],keys,true);
    expect(result.groups.size).toBe(1); expect(result.groups.get('BOSS')).toEqual([0]);
  });
  it('rejeita mapeamentos duplicados da mesma origem', () => {
    expect(() => partitionMultiBrandRows([row('BOSS','B1')],[{sourceValue:'BOSS',destinationBrands:['BOSS']},{sourceValue:' boss ',destinationBrands:['HUGO']}],keys,true)).toThrow();
  });
  it('conserva contagens e atribui cada linha uma única vez em 20 mil linhas simuladas', () => {
    const rows=Array.from({length:20000},(_,i)=>row('CLASS BC',['B1','H1','NONE','SHARED'][i%4],i+2));
    const result=partitionMultiBrandRows(rows,[{sourceValue:'CLASS BC',destinationBrands:['BOSS','HUGO']}],keys,true);
    expect(result.summary).toEqual({totalRows:20000,eligibleRows:10000,missingSourceRows:0,unselectedRows:0,unresolvedRows:5000,ambiguousRows:5000});
    const indices=[...(result.groups.get('BOSS')||[]),...(result.groups.get('HUGO')||[])];
    expect(new Set(indices).size).toBe(10000); expect(result.samples.length).toBe(50);
  });
});
