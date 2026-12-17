import {spawn} from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import {prisma} from '../config/prisma.js';
import {env} from '../config/env.js';

const root=path.resolve(env.STORAGE_ROOT);
// Resolve from configuration instead of from this source file. The latter changes
// when TypeScript is compiled into dist/ and made production OCR look in
// backend/src-tauri/vision, which does not exist.
const vision=path.resolve(env.VISION_ROOT);
const worker=path.join(vision,'processor.py');
const pending:string[]=[];
const activeJobs=new Set<string>();
const maxWorkers=Math.max(1,Math.min(Number(process.env.OCR_JOB_WORKERS)||Math.max(1,Math.floor((Number(process.env.NUMBER_OF_PROCESSORS)||2)/2)),4));
export type OcrProgress={processedPages:number;totalPages:number;progress:number;elapsedSeconds:number;estimatedSecondsRemaining:number;failedPages:number};
const progressByJob=new Map<string,OcrProgress>();
export const getOcrProgress=(jobId:string)=>progressByJob.get(jobId);
type OcrResultWord={text:string;confidence:number};
type OcrResultPage={pageNumber?:number;rawText?:string;averageConfidence?:number;engine?:string;words?:OcrResultWord[]};
type PersistedField={fieldName:string;extractedValue:string;normalizedValue:string;confidence:number|null;requiresReview:boolean;sourcePage?:number;sourceText?:string};
export type QrDetection={qrDetected?:boolean;qrRawValue?:string;qrUrl?:string|null;pageNumber?:number;boundingBox?:{x:number;y:number;width:number;height:number};requiresReview?:boolean;decoder?:string;variant?:string};

export function normalizeQrUrl(value:unknown){
  const text=String(value??'').trim();
  const candidate=text.match(/https?:\/\/[^\s<>"']+/i)?.[0]?.replace(/[),.;]+$/,'');
  if(!candidate)return undefined;
  try{const parsed=new URL(candidate);return ['http:','https:'].includes(parsed.protocol)&&Boolean(parsed.hostname)?parsed.toString():undefined}catch{return undefined}
}

const repairOcrText=(value:string)=>value.normalize('NFC').replace(/ZU�IGA/gi,'ZUÑIGA').replace(/SE�OR/gi,'SEÑOR').replace(/ACI�N/gi,'ACIÓN').replace(/�/g,' ').replace(/\s+/g,' ').trim();
const repairNameMarkers=(value:string)=>value.replace(/DO(?:\u00ef\u00bf(?:\u00bd|\ufffd)|\ufffd)A/gi,'DO\u00d1A');
const fold=(value:string)=>repairOcrText(value).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase('es-PE');
const cleanCode=(value:string)=>value.toUpperCase().replace(/[^0-9OILSBT-]/g,'').replace(/O/g,'0').replace(/[IL]/g,'1').replace(/S/g,'5').replace(/B/g,'8').replace(/T/g,'7').replace(/^[A-Z]{1,3}-?(?=\d)/,'').replace(/^0+(?=\d)/,'');
const numberLabel=String.raw`(?:n(?:[úu]mero|ro|[º°])|n°|nº)?`;
const monthNames='ene(?:ro)?|feb(?:rero)?|mar(?:zo)?|abr(?:il)?|may(?:o)?|jun(?:io)?|jul(?:io)?|ago(?:sto)?|sep(?:tiembre)?|oct(?:ubre)?|nov(?:iembre)?|dic(?:iembre)?';
const datePattern=String.raw`(?:\d{1,2}[/-]\d{1,2}[/-](?:18|19|20|21)\d{2}|\d{1,2}\s+(?:de\s+)?(?:${monthNames})\s+(?:de\s+)?(?:18|19|20|21)\d{2})`;
const stopName=/(?:\s*(?:[,;$]|\.)?\s*(?:a\s+favor\s+de|de\s+nacionalidad|identificad[oa]?\s+con|domiciliad[oa]?\s+en|con\s+domicilio|por\s+su\s+propio\s+derecho|quien\s+comparece|profesi[oó]n|ocupaci[oó]n|estado\s+civil)\b|[,;$])/i;
type Candidate={value:string;page:OcrResultPage;match:RegExpMatchArray;strength:number;ocrConfidence:number|null;requiresReview?:boolean};
const rawEvidence=(page:OcrResultPage,match:RegExpMatchArray)=>{
  const raw=String(page.rawText??'');const index=Math.max(0,Math.min(raw.length,match.index??0));
  return raw.slice(Math.max(0,index-45),Math.min(raw.length,index+match[0].length+75)).trim();
};
function candidateOcrConfidence(page:OcrResultPage,match:RegExpMatchArray){
  const tokens=new Set(fold(match[0]).split(/[^a-z0-9]+/).filter(token=>token.length>1));
  const wordScores=(page.words??[]).filter(word=>tokens.has(fold(word.text).replace(/[^a-z0-9]/g,''))&&Number.isFinite(word.confidence)&&word.confidence>=0).map(word=>Math.max(0,Math.min(100,word.confidence)));
  const values=wordScores.length?wordScores:[page.averageConfidence].filter((value):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>=0);
  return values.length?values.reduce((sum,value)=>sum+value,0)/values.length:null;
}
function collect(pages:OcrResultPage[],patterns:Array<{pattern:RegExp;value:(match:RegExpMatchArray)=>string|undefined;strength:number;normalize?:(value:string)=>string;validate?:(value:string)=>boolean}>):Candidate[]{
  const result:Candidate[]=[];
  for(const page of pages){
    const text=repairOcrText(repairNameMarkers(String(page.rawText??'')));
    for(const spec of patterns){
      const flags=spec.pattern.flags.includes('g')?spec.pattern.flags:`${spec.pattern.flags}g`;
      const pattern=new RegExp(spec.pattern.source,flags);
      for(const match of text.matchAll(pattern)){
        const raw=spec.value(match as RegExpMatchArray);if(!raw)continue;
        const value=(spec.normalize??repairOcrText)(raw).trim();if(!value||spec.validate&&!spec.validate(value))continue;
        const fullMatch=match as RegExpMatchArray;
        result.push({value,page,match:fullMatch,strength:spec.strength,ocrConfidence:candidateOcrConfidence(page,fullMatch)});
      }
    }
  }
  return result;
}
function resolveField(fieldName:string,candidates:Candidate[]):PersistedField{
  const byValue=new Map<string,Candidate[]>();
  for(const candidate of candidates){const key=fold(candidate.value);byValue.set(key,[...(byValue.get(key)??[]),candidate]);}
  const groupScore=(items:Candidate[])=>Math.max(...items.map(item=>item.strength))+Math.min(18,(items.length-1)*6);
  const groups=[...byValue.values()].sort((left,right)=>groupScore(right)-groupScore(left));
  const clearlyPreferred=groups.length>1&&groupScore(groups[0]!)-groupScore(groups[1]!)>=12;
  const conflict=groups.length>1&&!clearlyPreferred;const group=conflict?undefined:groups[0];
  const best=group?.slice().sort((left,right)=>right.strength-left.strength||(right.ocrConfidence??-1)-(left.ocrConfidence??-1))[0];
  const corroboration=group?Math.min(18,(group.length-1)*6):0;
  const measured=candidates.map(candidate=>candidate.ocrConfidence).filter((value):value is number=>typeof value==='number'&&Number.isFinite(value));
  const confidence=best?.ocrConfidence??(measured.length?measured.reduce((sum,value)=>sum+value,0)/measured.length:null);
  const requiresReview=conflict||!best||Boolean(best?.requiresReview)||confidence===null||confidence<45;
  const sourceText=conflict?groups.flatMap(items=>items.slice(0,1).map(item=>`Página ${item.page.pageNumber??'?'}: ${rawEvidence(item.page,item.match)}`)).join('\n'):best?rawEvidence(best.page,best.match):undefined;
  return {fieldName,extractedValue:conflict?'':best?.value??'',normalizedValue:conflict?'':best?.value??'',confidence,requiresReview,sourcePage:conflict?undefined:best?.page.pageNumber,sourceText};
}
function candidatesFor(pages:OcrResultPage[],pattern:RegExp,strength:number,normalize?:(value:string)=>string,validate?:(value:string)=>boolean,valueIndex=1){return collect(pages,[{pattern,value:match=>match[valueIndex],strength,normalize,validate}]);}
function normalizeDate(value:string){
  const numeric=value.match(/^(\d{1,2})[/-](\d{1,2})[/-]((?:18|19|20|21)\d{2})$/);
  let day:number,month:number,year:number;
  if(numeric){day=Number(numeric[1]);month=Number(numeric[2]);year=Number(numeric[3]);}
  else{
    const words=value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').match(new RegExp(`^(\\d{1,2})\\s+(?:de\\s+)?(${monthNames})\\s+(?:de\\s+)?((?:18|19|20|21)\\d{2})$`));
    if(!words)return '';
    const monthKey=words[2]!.slice(0,3);const months=['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];month=months.indexOf(monthKey)+1;day=Number(words[1]);year=Number(words[3]);
  }
  const date=new Date(Date.UTC(year,month-1,day));
  return date.getUTCFullYear()===year&&date.getUTCMonth()===month-1&&date.getUTCDate()===day?`${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`:'';
}
function contractorCandidates(pages:OcrResultPage[]):Candidate[]{
  const candidates:Candidate[]=[];
  const add=(page:OcrResultPage,match:RegExpMatchArray|undefined,strength:number)=>{
    if(!match?.[1])return;const value=repairOcrText(match[1]).replace(/^[,;:.-]+|[,;:.-]+$/g,'').trim();
    if(!validContractorName(value))return;
    candidates.push({value,page,match,strength,ocrConfidence:candidateOcrConfidence(page,match)});
  };
  for(const page of pages){
    const text=repairOcrText(repairNameMarkers(String(page.rawText??'')));
    const rolePattern=/(?:que\s+otorga|otorgante|otorgad[oa]\s+por|comparecen|contratante)\s*[:.-]?\s*([\s\S]{5,320}?)(?=\s*(?:[,;$.]\s*)?(?:a\s+favor\s+de|por\s+su\s+propio\s+derecho|identificad[oa]?\s+con|de\s+nacionalidad|domiciliad[oa]?\s+en)|$)/gi;
    for(const section of text.matchAll(rolePattern)){
      const content=section[1]??'';
  const names=[...content.matchAll(/(?:don(?:\s+a)?|do(?:\u00f1a|na|\ufffda|\u00ef\u00bf\ufffda)|señor(?:a)?)\s+([\p{L}][\p{L}'’-]*(?:\s+[\p{L}][\p{L}'’-]*){1,5}?)(?=\s+Y\s+(?:don|do(?:\u00f1a|na|\ufffda))|$)/giu)];
      if(names.length){
        const valid=names.map(name=>repairOcrText(name[1]??'').replace(/\s+/g,' ').trim()).filter(validContractorName);
        if(valid.length){const combined=valid.join('; ');const matched=section as RegExpMatchArray;candidates.push({value:combined,page,match:matched,strength:90,ocrConfidence:candidateOcrConfidence(page,matched),requiresReview:/\bcomparecen\b/i.test(section[0])});}
      }else{
        const direct=/^\s*([\p{L}][\p{L}'’-]+(?:\s+[\p{L}][\p{L}'’-]+){1,5})/u.exec(content);
        add(page,direct?Object.assign(direct,{index:(section.index??0)+(section[0]?.indexOf(content)??0)}):undefined,76);
      }
    }
    const seller=/DATOS\s+DEL\s+VENDEDOR[\s\S]{0,240}?nombre\s+y\s+apellidos\s*:\s*([\p{L}][\p{L}'’-]+(?:\s+[\p{L}][\p{L}'’-]+){1,5})(?=\s+(?:domicilio|profesi[oó]n|ocupaci[oó]n|documento\s+de\s+identidad|estado\s+civil))/giu;
    for(const match of text.matchAll(seller))add(page,match as RegExpMatchArray,82);
  }
  return candidates;
}
export function validContractorName(value:string){const cleaned=repairOcrText(value).replace(/^[,;:.-]+|[,;:.-]+$/g,'');const words=cleaned.match(/[\p{L}]{2,}/gu)??[];const letters=(cleaned.match(/[\p{L}]/gu)??[]).length;const digits=(cleaned.match(/\d/g)??[]).length;const symbols=(cleaned.match(/[^\p{L}\s'.,;-]/gu)??[]).length;return cleaned.length>=5&&cleaned.length<=120&&words.length>=2&&letters/Math.max(cleaned.length,1)>=.55&&digits===0&&symbols===0;}
export function extractScanFields(pages:OcrResultPage[]):PersistedField[]{
  const kardex=candidatesFor(pages,/\bKARDEX[_ ]HEADER\s*[^\d\n]{0,10}([A-Z]{0,3}-?\d{1,8})/gi,110,cleanCode,value=>/^\d{1,8}$/.test(value))
    .concat(candidatesFor(pages,/(?:\bKARDEX|\bKARDES|\bKARDEZ|\bC[ÓO]DIGO\s+KARDEX)\s*[^\d\n]{0,10}([A-Z]{0,3}-?\d{1,8})/gi,90,cleanCode,value=>/^\d{1,8}$/.test(value)))
    .concat(candidatesFor(pages,/\bK\s*[-:.]\s*(\d{2,8})\b/gi,74,cleanCode,value=>/^\d{2,8}$/.test(value)));
  const minute=candidatesFor(pages,/MINUTE_HEADER\s*[^\d\n]{0,10}(\d{1,8})/gi,110,value=>value.replace(/^0+(?=\d)/,''),value=>/^\d{1,8}$/.test(value))
    .concat(candidatesFor(pages,/(?:N(?:ÚMERO|UMERO|RO)?\s+DE\s+MINUTA|\bMINUTA)\s*[^\d\n]{0,10}(\d{1,8})/gi,88,value=>value.replace(/^0+(?=\d)/,''),value=>/^\d{1,8}$/.test(value)))
    .concat(candidatesFor(pages,/\b[MN]\s*[.:]\s*(\d{1,8})\b/gi,68,value=>value.replace(/^0+(?=\d)/,''),value=>/^\d{1,8}$/.test(value)));
  const folioExact:Candidate[]=[],folioRange:Candidate[]=[];
  for(const page of pages){const text=repairOcrText(String(page.rawText??''));const pattern=/\b(foja|fojas|folio|folios)\s*(?:N(?:[ÚU]MERO|RO|[º°])?\s*)?[:#.-]?\s*(\d{1,8})(?:\s*(a|hasta|[-–])\s*(\d{1,8}))?/gi;
    for(const match of text.matchAll(pattern)){const item=match as RegExpMatchArray;const isRange=Boolean(item[4]);const value=isRange?`${item[2]}-${item[4]}`:item[2]??'';const candidate={value,page,match:item,strength:isRange?88:88,ocrConfidence:candidateOcrConfidence(page,item)};(isRange?folioRange:folioExact).push(candidate);}}
  const specificInstrumentTypes=candidatesFor(pages,/\b(poder\s+especial|transferencia\s+vehicular|constituci[oó]n\s+de\s+empresa|testamento|acta(?:\s+de\s+[\p{L} ]{1,35})?)\b/giu,92,value=>repairOcrText(value).toUpperCase());
  const generalInstrumentTypes=candidatesFor(pages,/\b(escritura(?:\s+p[uú]blica)?)\b/giu,72,value=>repairOcrText(value).toUpperCase());
  const instrumentTypes=[...specificInstrumentTypes,...generalInstrumentTypes];
  const instrumentNumbers=candidatesFor(pages,/(?:\bESCRITURA(?:\s+P[ÚU]BLICA)?|\bINSTRUMENTO|\bE\s*[.]\s*P\s*[.]?)\s*[^\d\n]{0,12}(\d{1,8})/giu,92,value=>value.replace(/^0+(?=\d)/,''),value=>/^\d{1,8}$/.test(value))
    .concat(candidatesFor(pages,/\b(?:N[ÚU]MERO\s+DE\s+INSTRUMENTO|INSTRUMENTO\s+N[ÚU]MERO)\s*[:#.-]?\s*(\d{1,8})/giu,94,value=>value.replace(/^0+(?=\d)/,''),value=>/^\d{1,8}$/.test(value)));
  const tomes=candidatesFor(pages,/\bTOMO\s*(?:N(?:[ÚU]MERO|RO|[º°])?\s*)?[:#.-]?\s*(\d{1,5}|[IVXLCDM]{1,12})\b/giu,88,value=>value.toUpperCase(),value=>/^\d{1,5}$/.test(value)||/^[IVXLCDM]{1,12}$/.test(value));
  const dates=candidatesFor(pages,new RegExp(`(?:FECHA\\s*[:#.-]?\\s*|\\bA\\s+LOS\\s+)(${datePattern})`,'giu'),92,normalizeDate,value=>Boolean(value));
  const legalAct=candidatesFor(pages,/\b(compraventa|compraventa\s+de\s+bien\s+inmueble|donaci[oó]n|poder\s+(?:especial|general)|hipoteca|transferencia\s+vehicular|constituci[oó]n\s+de\s+empresa|testamento|anticipo\s+de\s+leg[ií]tima|permuta|mutuo|arrendamiento)\b/giu,76,value=>fold(value).replace(/\s+/g,'-'));
  const contractor=contractorCandidates(pages);
  const type=resolveField('instrumentType',instrumentTypes);
  const registryValue=type.normalizedValue?/poder/i.test(type.normalizedValue)?'poderes':/acta/i.test(type.normalizedValue)?'actas':/testamento/i.test(type.normalizedValue)?'testamentos':'escrituras-publicas':'';
  const registryCandidate=type.normalizedValue?instrumentTypes.filter(item=>fold(item.value)===fold(type.normalizedValue)):[];
  const number=resolveField('instrumentNumber',instrumentNumbers);
  return [
    resolveField('kardexNumber',kardex),resolveField('minuteNumber',minute),resolveField('printedFolio',folioExact),resolveField('folioRange',folioRange),
    {...resolveField('destinationRegistryType',registryCandidate),normalizedValue:registryValue||'',extractedValue:registryValue||'',requiresReview:type.requiresReview||!registryValue,sourcePage:type.sourcePage,sourceText:type.sourceText,confidence:type.confidence},
    resolveField('destinationInstrumentNumber',candidatesFor(pages,/\b(?:INSTRUMENTO|N[ÚU]MERO)\s+DE\s+DESTINO\s*[:#.-]?\s*(\d{1,8})/giu,94,value=>value.replace(/^0+(?=\d)/,''),value=>/^\d{1,8}$/.test(value))),type,number,resolveField('tomeNumber',tomes),resolveField('documentDate',dates),resolveField('legalAct',legalAct),resolveField('primaryContractor',contractor),
  ];
}

export function qrDetectionFields(detections:QrDetection[]):PersistedField[]{
  return detections.flatMap(detection=>{
    const raw=String(detection.qrRawValue??'').trim();
    if(!detection.qrDetected||!raw)return [];
    const qrUrl=normalizeQrUrl(detection.qrUrl??raw);
    const page=Number(detection.pageNumber)||undefined;
    const review=Boolean(detection.requiresReview||!qrUrl);
    const evidence=`QR decodificado con ${detection.decoder??'lector dedicado'}${detection.variant?` (${detection.variant})`:''}.`;
    const fields:PersistedField[]=[
      {fieldName:'qrDetected',extractedValue:'true',normalizedValue:'true',confidence:1,requiresReview:false,sourcePage:page,sourceText:evidence},
      {fieldName:'qrRawValue',extractedValue:raw,normalizedValue:raw,confidence:1,requiresReview:review,sourcePage:page,sourceText:evidence},
      {fieldName:'qrPageNumber',extractedValue:String(page??''),normalizedValue:String(page??''),confidence:1,requiresReview:false,sourcePage:page,sourceText:evidence},
      {fieldName:'qrBoundingBox',extractedValue:JSON.stringify(detection.boundingBox??{}),normalizedValue:JSON.stringify(detection.boundingBox??{}),confidence:1,requiresReview:false,sourcePage:page,sourceText:evidence},
    ];
    if(qrUrl)fields.push({fieldName:'qrUrl',extractedValue:qrUrl,normalizedValue:qrUrl,confidence:1,requiresReview:false,sourcePage:page,sourceText:evidence});
    return fields;
  });
}

async function reuseCachedResult(jobId:string,fileHash:string){const cached=await prisma.documentProcessingJob.findFirst({where:{id:{not:jobId},fileHash,status:{in:['REVIEW_REQUIRED','COMPLETED']}},orderBy:{updatedAt:'desc'},include:{ocrPages:true,ocrFields:true}});if(!cached?.ocrPages.length)return false;await prisma.$transaction(async tx=>{await tx.ocrPage.createMany({data:cached.ocrPages.map(page=>({jobId,pageNumber:page.pageNumber,text:page.text,confidence:page.confidence,engine:`cache:${page.engine}`}))});if(cached.ocrFields.length)await tx.ocrField.createMany({data:cached.ocrFields.map(field=>({jobId,fieldName:field.fieldName,extractedValue:field.extractedValue,normalizedValue:field.normalizedValue,confidence:field.confidence,requiresReview:field.requiresReview,sourcePage:field.sourcePage,sourceText:field.sourceText}))});await tx.documentProcessingJob.update({where:{id:jobId},data:{status:'REVIEW_REQUIRED',errorMessage:null}})});progressByJob.set(jobId,{processedPages:cached.pageCount,totalPages:cached.pageCount,progress:100,elapsedSeconds:0,estimatedSecondsRemaining:0,failedPages:0});return true}
export async function enqueueOcrJob(jobId:string){const job=await prisma.documentProcessingJob.findUnique({where:{id:jobId}});if(!job)throw new Error('Trabajo documental inexistente.');if(['OCR_PROCESSING','REVIEW_REQUIRED','COMPLETED'].includes(job.status))return {jobId,status:job.status};if(await reuseCachedResult(jobId,job.fileHash))return {jobId,status:'REVIEW_REQUIRED'};if(activeJobs.size>=maxWorkers){if(!pending.includes(jobId))pending.push(jobId);await prisma.documentProcessingJob.update({where:{id:jobId},data:{status:'OCR_PENDING'}});return {jobId,status:'OCR_PENDING'}}await launch(job);return {jobId,status:'OCR_PROCESSING'}}
export async function recoverOcrQueue(){
  const jobs=await prisma.documentProcessingJob.findMany({where:{status:{in:['OCR_PENDING','OCR_PROCESSING']}},orderBy:{createdAt:'asc'},select:{id:true}});
  if(!jobs.length)return 0;
  await prisma.documentProcessingJob.updateMany({where:{id:{in:jobs.map(job=>job.id)}},data:{status:'OCR_PENDING'}});
  for(const job of jobs)await enqueueOcrJob(job.id);
  return jobs.length;
}
async function launch(job:{id:string;temporaryPath:string}){activeJobs.add(job.id);progressByJob.set(job.id,{processedPages:0,totalPages:0,progress:0,elapsedSeconds:0,estimatedSecondsRemaining:0,failedPages:0});await prisma.documentProcessingJob.update({where:{id:job.id},data:{status:'OCR_PROCESSING',errorMessage:null}});void runOcr(job.id,path.resolve(root,job.temporaryPath))}
async function startNext(completedJobId?:string){if(completedJobId)activeJobs.delete(completedJobId);while(activeJobs.size<maxWorkers){const jobId=pending.shift();if(!jobId)return;const job=await prisma.documentProcessingJob.findUnique({where:{id:jobId}});if(!job||job.status==='CANCELLED')continue;await launch(job)}}
const exists=async(value:string)=>fs.access(value).then(()=>true).catch(()=>false);
const sanitize=(value:string)=>value.replaceAll(root,'[storage]').replaceAll(process.cwd(),'[app]').replace(/[\r\n]+/g,' ').slice(-1200).trim();
async function runtime(){const pythonCandidates=[process.env.PYTHON_EXECUTABLE,path.join(vision,'.venv','Scripts','python.exe'),path.join(vision,'.venv','bin','python'),'python'].filter(Boolean) as string[];const checkedPython=await Promise.all(pythonCandidates.map(async candidate=>({candidate,valid:candidate==='python'||await exists(candidate)})));const python=checkedPython.find(item=>item.valid)?.candidate??'python';const tesseractCandidates=[process.env.TESSERACT_EXECUTABLE,'C:\\Program Files\\Tesseract-OCR\\tesseract.exe','C:\\Program Files (x86)\\Tesseract-OCR\\tesseract.exe'].filter(Boolean) as string[];const checkedTesseract=await Promise.all(tesseractCandidates.map(async candidate=>({candidate,valid:await exists(candidate)})));return {python,tesseract:checkedTesseract.find(item=>item.valid)?.candidate}}
async function failJob(jobId:string,technical:string){const match=/\b([A-Z][A-Z_]+):\s*(.*)/.exec(technical);const errorCode=match?.[1]??'OCR_ENGINE_FAILED';const message=sanitize(match?.[2]??technical);console.error(`[OCR] Fallo job=${jobId} errorCode=${errorCode} detail=${message}`);await prisma.documentProcessingJob.update({where:{id:jobId},data:{status:'FAILED',errorMessage:`${errorCode}: ${message}`}}).catch(()=>undefined)}
async function runOcr(jobId:string,source:string){
  const session=path.join(root,'ocr-sessions',jobId);await fs.mkdir(session,{recursive:true});
  const resultPath=path.join(session,'ocr-result.json');
  try{
    const stat=await fs.stat(source).catch(()=>undefined);if(!stat?.isFile())throw new Error('TEMP_UPLOAD_NOT_FOUND: No existe la carga temporal.');if(stat.size<=0)throw new Error('PDF_OPEN_FAILED: El PDF temporal está vacío.');
    const handle=await fs.open(source,'r');const signature=Buffer.alloc(4);await handle.read(signature,0,4,0);await handle.close();if(signature.toString()!=='%PDF')throw new Error('PDF_OPEN_FAILED: La carga temporal no es un PDF válido.');
    console.info(`[OCR] PDF encontrado job=${jobId}`);console.info(`[OCR] Tamaño válido job=${jobId} bytes=${stat.size}`);
    const selected=await runtime();console.info(`[OCR] Worker iniciado job=${jobId}`);console.info(`[OCR] Python utilizado: ${path.basename(selected.python)}`);if(!selected.tesseract)throw new Error('TESSERACT_NOT_FOUND: No se encontró el ejecutable de Tesseract.');
    await fs.rm(resultPath,{force:true});
    const child=spawn(selected.python,[worker,'recognize','--source',source,'--session',session,'--output',resultPath],{windowsHide:true,env:{...process.env,TESSERACT_EXECUTABLE:selected.tesseract}});let output='';let error='';let spawnFailed=false;
    child.stdout.on('data',chunk=>{output=(output+chunk.toString()).slice(-64_000)});let stderrBuffer='';child.stderr.on('data',chunk=>{stderrBuffer+=chunk.toString();const lines=stderrBuffer.split(/\r?\n/);stderrBuffer=lines.pop()??'';for(const raw of lines){if(raw.startsWith('PROGRESS ')){try{progressByJob.set(jobId,JSON.parse(raw.slice(9)) as OcrProgress)}catch{/* Se ignora únicamente una actualización de progreso malformada. */}continue}const line=sanitize(raw);if(line)console.info(`${line} job=${jobId}`)}error=(error+chunk.toString()).slice(-4000)});
    child.on('error',reason=>{spawnFailed=true;void failJob(jobId,`OCR_ENGINE_FAILED: ${sanitize(reason.message)}`).finally(()=>startNext(jobId))});
    child.on('close',async code=>{if(spawnFailed)return;try{if(code!==0)throw new Error(sanitize(error)||'OCR_ENGINE_FAILED: El worker OCR terminó con error.');const serialized=await fs.readFile(resultPath,'utf8').catch(()=>output);const result=JSON.parse(serialized) as {pages?:OcrResultPage[];qrCodes?:QrDetection[];metrics?:Record<string,unknown>};const pages=result.pages??[];if(!pages.length)throw new Error('OCR_RESULT_EMPTY: El worker no devolvió páginas.');const fields=[...extractScanFields(pages),...qrDetectionFields(result.qrCodes??[])];await prisma.$transaction(async tx=>{await tx.ocrPage.deleteMany({where:{jobId}});await tx.ocrField.deleteMany({where:{jobId}});for(let offset=0;offset<pages.length;offset+=100){await tx.ocrPage.createMany({data:pages.slice(offset,offset+100).map(page=>({jobId,pageNumber:Number(page.pageNumber),text:String(page.rawText??''),confidence:Number(page.averageConfidence??0),engine:String(page.engine??'tesseract')}))})}if(fields.length)await tx.ocrField.createMany({data:fields.map(field=>({...field,jobId}))});await tx.documentProcessingJob.update({where:{id:jobId},data:{status:'REVIEW_REQUIRED',errorMessage:null}})},{maxWait:10_000,timeout:120_000});console.info(`[OCR] Métricas job=${jobId} ${JSON.stringify(result.metrics??{})}`);}catch(reason){await failJob(jobId,reason instanceof Error?reason.message:String(reason))}finally{await fs.rm(resultPath,{force:true}).catch(()=>undefined);void startNext(jobId)}});
  }catch(reason){await failJob(jobId,reason instanceof Error?reason.message:String(reason));void startNext(jobId)}
}
