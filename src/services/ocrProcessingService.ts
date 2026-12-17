import {apiRequest} from './apiClient';
import type {ReviewValues} from '../domain/document-domain';
export type OcrJobStartResponse={jobId:string;status:string};
export type OcrJobStatus={jobId:string;status:string;currentStage?:string;totalPages?:number;processedPages?:number;progress?:number;elapsedSeconds?:number;estimatedSecondsRemaining?:number;failedPages?:number;errorCode?:string;error?:string|null};
export type OcrField={fieldName:string;normalizedValue?:string;extractedValue?:string;confidence?:number|null;requiresReview?:boolean;pageNumber?:number;sourceText?:string};
export type OcrJobResults={documentClass?:string;documentLocation?:Record<string,unknown>;location?:Record<string,unknown>;pages:unknown[];fields:OcrField[];confirmedFields?:OcrField[];reviewFields?:OcrField[];reviewCount:number};
type ReviewTarget=keyof Pick<ReviewValues,'kardexNumber'|'destinationRegistryTypeId'|'destinationInstrumentNumber'|'minuteNumber'|'printedFolio'|'documentDate'|'legalActId'|'primaryContractor'|'instrumentType'|'instrumentNumber'|'qrUrl'>;
const aliases:Record<ReviewTarget,string[]>={
  kardexNumber:['kardexNumber','kardex','kardex_number'],
  destinationRegistryTypeId:['destinationRegistryType','destinationRegistryTypeId','registryType'],
  // These are deliberately separate: an instrument number must not silently
  // populate a destination number (or vice versa).
  destinationInstrumentNumber:['destinationInstrumentNumber','destination_instrument_number'],
  minuteNumber:['minuteNumber','minuta','minute'],
  printedFolio:['printedFolio','folio','foja'],
  documentDate:['documentDate','date','fecha'],
  legalActId:['legalAct','legalActId','actoJuridico'],
  primaryContractor:['primaryContractor','contractor','contratante'],
  instrumentType:['instrumentType','destinationInstrumentType'],
  instrumentNumber:['instrumentNumber'],
  qrUrl:['qrUrl','qr_url'],
};
export const normalizeExtractedFieldName=(value:string)=>value.normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/gi,'').toLowerCase();
export const normalizeOcrFieldName=normalizeExtractedFieldName;
const normalizedAliases=Object.fromEntries(Object.entries(aliases).map(([target,names])=>[target,names.map(normalizeOcrFieldName)])) as Record<ReviewTarget,string[]>;
const normalizeDate=(value:string)=>{const match=value.match(/^(\d{1,2})[/-](\d{1,2})[/-]((?:18|19|20|21)\d{2})$/);if(!match)return value;const day=Number(match[1]),month=Number(match[2]),year=Number(match[3]),date=new Date(Date.UTC(year,month-1,day));return date.getUTCFullYear()===year&&date.getUTCMonth()===month-1&&date.getUTCDate()===day?`${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`:value};
const normalizeCatalogValue=(target:ReviewTarget,value:string)=>target==='destinationRegistryTypeId'||target==='legalActId'?value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\s+/g,'-'):target==='documentDate'?normalizeDate(value):value.trim();
const fieldValue=(field:OcrField)=>String(field.normalizedValue||field.extractedValue||'').trim();
function resolvedOcrField(fields:OcrField[],target:ReviewTarget):OcrField|undefined{
  const names=normalizedAliases[target];
  const matches=fields.filter(field=>names.includes(normalizeOcrFieldName(field.fieldName))&&(fieldValue(field)||field.sourceText||field.requiresReview));
  if(!matches.length)return undefined;
  const groups=new Map<string,OcrField[]>();
  for(const field of matches){const value=fieldValue(field);if(!value)continue;const normalized=normalizeCatalogValue(target,value);groups.set(normalized,[...(groups.get(normalized)??[]),field]);}
  if(groups.size>1){
    const evidence=matches.map(field=>`Página ${field.pageNumber??'?'}: ${field.sourceText??(fieldValue(field)||'candidato sin evidencia')}`).join('\n');
    return {fieldName:String(target),normalizedValue:'',extractedValue:'',requiresReview:true,sourceText:evidence};
  }
  const candidates=[...groups.values()][0]??matches;
  return candidates.slice().sort((left,right)=>Number(Boolean(left.requiresReview))-Number(Boolean(right.requiresReview))||(right.confidence??-1)-(left.confidence??-1))[0];
}
export function findOcrField(fields:OcrField[],target:ReviewTarget){return resolvedOcrField(fields,target)}
export function mapOcrFieldsToReview(fields:OcrField[]){
  const output:Partial<ReviewValues>={};
  for(const target of Object.keys(aliases) as ReviewTarget[]){
    const field=resolvedOcrField(fields,target);const value=field?fieldValue(field):'';
    // A flagged candidate is evidence for a human, never a prefilled value.
    if(field&&!field.requiresReview&&value)output[target]=normalizeCatalogValue(target,value);
  }
  return output;
}
export function mergeOcrFieldsIntoReview(current:ReviewValues,fields:OcrField[],manuallyEdited:ReadonlySet<keyof ReviewValues>){const detected=mapOcrFieldsToReview(fields);return {...current,...Object.fromEntries(Object.entries(detected).filter(([key])=>!manuallyEdited.has(key as keyof ReviewValues)))} as ReviewValues}
export function reviewTargetsFromOcrFields(fields:OcrField[]){const targets=new Set<keyof ReviewValues>();for(const target of Object.keys(aliases) as ReviewTarget[]){const field=resolvedOcrField(fields,target);if(!field||field.requiresReview||!fieldValue(field))targets.add(target)}return targets}
export const ocrProcessingService={start:(uploadId:string,signal?:AbortSignal)=>apiRequest<OcrJobStartResponse>(`/documents/${uploadId}/ocr/start`,{method:'POST',body:JSON.stringify({}),signal}),status:(jobId:string)=>apiRequest<OcrJobStatus>(`/documents/${jobId}/job`),results:(jobId:string)=>apiRequest<OcrJobResults>(`/documents/document-processing-jobs/${jobId}/results`)};
