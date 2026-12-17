import {describe,expect,it} from 'vitest';
import {findOcrField,mapOcrFieldsToReview,mergeOcrFieldsIntoReview,normalizeExtractedFieldName} from '../../src/services/ocrProcessingService';

describe('OCR review mapping',()=>{
  it('does not prefill values marked for review',()=>{
    expect(mapOcrFieldsToReview([{fieldName:'printedFolio',normalizedValue:'22',requiresReview:true}]).printedFolio).toBeUndefined();
  });
  it('maps distinct instrument and destination fields without aliases overlapping',()=>{
    expect(mapOcrFieldsToReview([{fieldName:'instrumentNumber',normalizedValue:'468'}])).toMatchObject({instrumentNumber:'468'});
    expect(mapOcrFieldsToReview([{fieldName:'instrumentNumber',normalizedValue:'468'}]).destinationInstrumentNumber).toBeUndefined();
    expect(mapOcrFieldsToReview([{fieldName:'destinationInstrumentNumber',normalizedValue:'119'}]).instrumentNumber).toBeUndefined();
  });
  it('sends contradictory candidates to review with page evidence',()=>{
    const fields=[{fieldName:'kardexNumber',normalizedValue:'468',pageNumber:1,sourceText:'KARDEX 468'},{fieldName:'kardexNumber',normalizedValue:'469',pageNumber:4,sourceText:'KARDEX 469'}];
    expect(mapOcrFieldsToReview(fields).kardexNumber).toBeUndefined();
    expect(findOcrField(fields,'kardexNumber')).toMatchObject({requiresReview:true,sourceText:expect.stringContaining('Página 4')});
  });
  it('normalizes canonical keys and aliases',()=>expect(['KARDEXNUMBER','kardex_number','Kardex Number'].map(normalizeExtractedFieldName)).toEqual(['kardexnumber','kardexnumber','kardexnumber']));
  it('merges late results without replacing manual edits',()=>{
    const current={kardexNumber:'41246',minuteNumber:'',printedFolio:'',instrumentType:'',instrumentNumber:'',destinationRegistryTypeId:'',destinationInstrumentNumber:'',documentDate:'',legalActId:'',primaryContractor:'',qrUrl:''};
    const merged=mergeOcrFieldsIntoReview(current,[{fieldName:'kardexNumber',normalizedValue:'41245'},{fieldName:'minuteNumber',normalizedValue:'462'}],new Set(['kardexNumber']));
    expect(merged.kardexNumber).toBe('41246');expect(merged.minuteNumber).toBe('462');
  });
});
