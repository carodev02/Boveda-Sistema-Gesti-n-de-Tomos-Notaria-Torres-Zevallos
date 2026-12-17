import {describe,expect,it} from 'vitest';
import {extractScanFields} from '../src/services/ocr-worker.service';

const field=(pages:Array<{pageNumber:number;rawText:string;averageConfidence?:number}>,name:string)=>extractScanFields(pages).find(item=>item.fieldName===name);

describe('OCR notarial extraction evidence',()=>{
  it('leaves conflicting Kardex values blank and includes evidence from both pages',()=>{
    const result=field([{pageNumber:1,averageConfidence:91,rawText:'KARDEX: 468'},{pageNumber:4,averageConfidence:94,rawText:'KARDEX: 469'}],'kardexNumber');
    expect(result).toMatchObject({normalizedValue:'',requiresReview:true,confidence:92.5});
    expect(result?.sourceText).toContain('Página 1:');
    expect(result?.sourceText).toContain('Página 4:');
  });
  it('combines distinct labelled data across pages and retains each field page',()=>{
    const pages=[{pageNumber:1,averageConfidence:91,rawText:'KARDEX: 468'},{pageNumber:3,averageConfidence:93,rawText:'MINUTA N° 127 FOJA 45-49'},{pageNumber:6,averageConfidence:96,rawText:'FECHA: 12/08/1998'}];
    expect(field(pages,'kardexNumber')).toMatchObject({normalizedValue:'468',sourcePage:1,confidence:91,requiresReview:false});
    expect(field(pages,'minuteNumber')).toMatchObject({normalizedValue:'127',sourcePage:3});
    expect(field(pages,'folioRange')).toMatchObject({normalizedValue:'45-49',sourcePage:3});
    expect(field(pages,'documentDate')).toMatchObject({normalizedValue:'1998-08-12',sourcePage:6});
  });
  it('does not copy the document instrument number to destinationInstrumentNumber',()=>{
    const pages=[{pageNumber:1,averageConfidence:95,rawText:'ESCRITURA N° 629'}];
    expect(field(pages,'instrumentNumber')?.normalizedValue).toBe('629');
    expect(field(pages,'destinationInstrumentNumber')?.normalizedValue).toBe('');
    expect(field(pages,'destinationInstrumentNumber')?.requiresReview).toBe(true);
  });
  it('does not invent OCR confidence when the engine provides none',()=>{
    const result=field([{pageNumber:2,rawText:'KARDEX: 468'}],'kardexNumber');
    expect(result).toMatchObject({normalizedValue:'468',confidence:null,requiresReview:true,sourcePage:2});
  });
});
