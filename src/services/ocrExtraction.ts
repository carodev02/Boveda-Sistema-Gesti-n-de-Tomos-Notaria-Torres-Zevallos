export type OcrWord={text:string;confidence:number;pageNumber:number;x:number;y:number;width:number;height:number};
export type SpatialOcrWord={text:string;confidence:number;pageNumber:number;x0:number;y0:number;x1:number;y1:number};
export type ExtractedField={fieldName:string;rawValue:string|null;normalizedValue:string|null;pageNumber?:number;sourceText?:string;confidence:number|null;ocrConfidence?:number;extractionConfidence:number|null;extractionMethod:'REGEX'|'LABEL_VALUE'|'CATALOG_MATCH';requiresReview:boolean;alternatives:string[]};
export type NotarialTextPage={pageNumber:number;text:string;source:'DIGITAL'|'OCR';ocrConfidence?:number};

const repairOcrText=(value:string)=>value.normalize('NFC').replace(/NÂ[º°]/gi,'N°').replace(/N\.Âº/gi,'N°').replace(/PÃšBLICA/gi,'PÚBLICA').replace(/DOï¿½A|DO�A/gi,'DOÑA').replace(/SEÃ‘OR|SE�OR/gi,'SEÑOR').replace(/ZUï¿½IGA|ZU�IGA/gi,'ZUÑIGA').replace(/ï¿½|�/g,' ');
const repairText=(value:string)=>value.normalize('NFC').replace(/N\.?\u00c2?[º°]/gi,'N°').replace(/P(?:\u00c3\u0161|\u00fa)BLICA/gi,'PÚBLICA').replace(/DO(?:\u00ef\u00bf\u00bd|\ufffd)A/gi,'DOÑA').replace(/\u00ef\u00bf\u00bd|\ufffd/g,' ');
const clean=(value:string)=>repairText(value).replace(/\s+/g,' ').trim();
const fold=(value:string)=>clean(value).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
const normalizeCode=(value:string)=>value.toUpperCase().replace(/[^0-9OILSBT-]/g,'').replace(/O/g,'0').replace(/[IL]/g,'1').replace(/S/g,'5').replace(/B/g,'8').replace(/T/g,'7').replace(/^[A-Z]{1,3}-?(?=\d)/,'').replace(/^0+(?=\d)/,'');
type Candidate={raw:string;value:string;sourceText:string;strength:number};
function matches(text:string,pattern:RegExp,valueIndex=1,strength=80,normalize:(value:string)=>string=clean):Candidate[]{
  const flags=pattern.flags.includes('g')?pattern.flags:`${pattern.flags}g`;const global=new RegExp(pattern.source,flags);const output:Candidate[]=[];
  for(const match of text.matchAll(global)){const raw=String(match[valueIndex]??'').trim();if(!raw)continue;const value=normalize(raw);if(!value)continue;const start=Math.max(0,(match.index??0)-40),end=Math.min(text.length,(match.index??0)+match[0].length+60);output.push({raw,value,sourceText:text.slice(start,end).trim(),strength});}
  return output;
}
function resolved(fieldName:string,candidates:Candidate[],ocrConfidence?:number,method:ExtractedField['extractionMethod']='LABEL_VALUE'):ExtractedField{
  const byValue=new Map<string,Candidate[]>();for(const candidate of candidates){const key=fold(candidate.value);byValue.set(key,[...(byValue.get(key)??[]),candidate]);}
  const groups=[...byValue.values()].sort((left,right)=>Math.max(...right.map(item=>item.strength))-Math.max(...left.map(item=>item.strength)));
  const preferred=groups.length>1&&Math.max(...groups[0]!.map(item=>item.strength))-Math.max(...groups[1]!.map(item=>item.strength))>=12;
  const conflict=groups.length>1&&!preferred;const group=conflict?undefined:groups[0];const best=group?.slice().sort((left,right)=>right.strength-left.strength||right.sourceText.length-left.sourceText.length)[0];
  const extractionConfidence:null=null;
  const realOcrConfidence=typeof ocrConfidence==='number'&&Number.isFinite(ocrConfidence)?Math.max(0,Math.min(100,ocrConfidence)):undefined;
  const alternatives=groups.length>1?groups.map(group=>group[0]!.value):[];
  const sourceText=groups.length>1?groups.map(group=>group[0]!.sourceText).join('\n--- candidato distinto ---\n'):best?.sourceText;
  return {fieldName,rawValue:conflict?null:best?.raw??null,normalizedValue:conflict?null:best?.value??null,sourceText,confidence:realOcrConfidence??null,ocrConfidence:realOcrConfidence,extractionConfidence,requiresReview:conflict||!best||(realOcrConfidence!==undefined&&realOcrConfidence<45),extractionMethod:method,alternatives};
}
export function validContractorName(value:string){const cleaned=clean(value).replace(/^[,;:.-]+|[,;:.-]+$/g,'');const words=cleaned.match(/[\p{L}]{2,}/gu)??[];const letters=(cleaned.match(/[\p{L}]/gu)??[]).length;const digits=(cleaned.match(/\d/g)??[]).length;const symbols=(cleaned.match(/[^\p{L}\s'.,;-]/gu)??[]).length;return cleaned.length>=5&&cleaned.length<=120&&words.length>=2&&letters/Math.max(cleaned.length,1)>=.55&&digits===0&&symbols===0}
export function normalizeOcrText(text:string){return repairText(text).replace(/\r/g,'').split('\n').map(clean).filter(Boolean).join('\n');}
const codeValue=(value:string)=>normalizeCode(value.replace(/[^0-9OILSBT]/g,''));
export function extractSpatialHistoricalFields(words:SpatialOcrWord[]){
  const output:Partial<Record<'kardexNumber'|'instrumentNumber'|'minuteNumber'|'printedFolio'|'unclassifiedAv',string>>={};
  const normalized=words.map(word=>({...word,token:word.text.toUpperCase().replace(/[^A-Z0-9ÁÉÍÓÚÑÜ.°º:-]/g,'')})).filter(word=>word.token);
  const labels=[
    {field:'kardexNumber' as const,patterns:[/^K(?:ARDEX)?[.:°º-]?$/,/^X[.:°º-]?$/]},
    {field:'instrumentNumber' as const,patterns:[/^E[.:°º-]?$/]},
    {field:'minuteNumber' as const,patterns:[/^[MN][.:°º-]?$/]},
    {field:'printedFolio' as const,patterns:[/^FOJAS?[.:°º-]?$/,/^FOLIOS?[.:°º-]?$/]},
    {field:'unclassifiedAv' as const,patterns:[/^A[.:]?V[.:°º-]?$/]},
  ];
  for(const label of labels){
    const candidates:Array<{value:string;score:number}>=[];
    for(const anchor of normalized){let inline:string|undefined;
      for(const pattern of label.patterns){const source=pattern.source.replace(/\$$/,'');const match=new RegExp(`${source}([0-9OILSBT]{1,8})$`,'i').exec(anchor.token);if(match){inline=codeValue(match[1]!);break}}
      if(inline)candidates.push({value:inline,score:Math.max(0,anchor.confidence)+40});
      if(!label.patterns.some(pattern=>pattern.test(anchor.token)))continue;
      const height=Math.max(8,anchor.y1-anchor.y0),centerY=(anchor.y0+anchor.y1)/2;
      for(const candidate of normalized){if(candidate===anchor||candidate.pageNumber!==anchor.pageNumber)continue;const value=codeValue(candidate.token);if(!value||value.length>8)continue;const candidateCenterY=(candidate.y0+candidate.y1)/2,dx=candidate.x0-anchor.x1,dy=Math.abs(candidateCenterY-centerY);const sameLine=dx>=-height*.3&&dx<=height*14&&dy<=height*1.25;const below=Math.abs(candidate.x0-anchor.x0)<=height*4&&candidate.y0>=anchor.y1&&candidate.y0-anchor.y1<=height*3;if(!sameLine&&!below)continue;const distance=Math.max(0,dx)+dy*2;const labelFit=label.field==='kardexNumber'?value.length>=2:value.length<=4;candidates.push({value,score:Math.max(0,anchor.confidence)+Math.max(0,candidate.confidence)+(labelFit?18:0)-distance/height*8})}
    }
    candidates.sort((left,right)=>right.score-left.score);const best=candidates[0],runner=candidates.find(item=>item.value!==best?.value);
    // A nearby alternative with comparable OCR/geometry evidence is an
    // ambiguity, not a reason to select whichever candidate appeared first.
    if(best&&best.score>=45&&(!runner||best.score-runner.score>=14))output[label.field]=label.field==='kardexNumber'?best.value.replace(/^0+(?=\d)/,''):best.value;
  }
  return output;
}

const monthPattern='ene(?:ro)?|feb(?:rero)?|mar(?:zo)?|abr(?:il)?|may(?:o)?|jun(?:io)?|jul(?:io)?|ago(?:sto)?|sep(?:tiembre)?|oct(?:ubre)?|nov(?:iembre)?|dic(?:iembre)?';
const dateSource=String.raw`(?:\d{1,2}[/-]\d{1,2}[/-](?:18|19|20|21)\d{2}|\d{1,2}\s+(?:de\s+)?(?:${monthPattern})\s+(?:de\s+)?(?:18|19|20|21)\d{2})`;
function normalizeDate(value:string){
  const numeric=value.match(/^(\d{1,2})[/-](\d{1,2})[/-]((?:18|19|20|21)\d{2})$/);let day:number,month:number,year:number;
  if(numeric){day=Number(numeric[1]);month=Number(numeric[2]);year=Number(numeric[3]);}
  else{const words=value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').match(new RegExp(`^(\\d{1,2})\\s+(?:de\\s+)?(${monthPattern})\\s+(?:de\\s+)?((?:18|19|20|21)\\d{2})$`));if(!words)return '';const months=['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];month=months.indexOf(words[2]!.slice(0,3))+1;day=Number(words[1]);year=Number(words[3]);}
  const date=new Date(Date.UTC(year,month-1,day));return date.getUTCFullYear()===year&&date.getUTCMonth()===month-1&&date.getUTCDate()===day?`${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`:'';
}
function contractorCandidates(text:string):Candidate[]{
  const output:Candidate[]=[];const role=/(?:que\s+otorga|otorgante|otorgad[oa]\s+por|comparecen?|vendedor(?:a)?|contratante)\s*[:.-]?\s*([\s\S]{5,320}?)(?=\s+(?:a\s+favor\s+de|por\s+su\s+propio\s+derecho|identificad[oa]?\s+con|de\s+nacionalidad|domiciliad[oa]?\s+en)|$)/gi;
  for(const section of text.matchAll(role)){const content=section[1]??'';const names=[...content.matchAll(/(?:don(?:\s+a)?|doña|dona|señor(?:a)?)\s+([\p{L}][\p{L}'’-]*(?:\s+[\p{L}][\p{L}'’-]*){1,5})/giu)].map(match=>clean(match[1]??'')).filter(validContractorName);if(names.length){output.push({raw:names.join('; '),value:names.join('; '),sourceText:section[0].slice(0,320),strength:90});continue;}const direct=/^\s*([\p{L}][\p{L}'’-]+(?:\s+[\p{L}][\p{L}'’-]+){1,5})/u.exec(content);if(direct&&validContractorName(direct[1]!))output.push({raw:direct[1]!,value:clean(direct[1]!),sourceText:section[0].slice(0,320),strength:74});}
  const seller=/nombre\s+y\s+apellidos\s*:\s*([\p{L}][\p{L}'’-]+(?:\s+[\p{L}][\p{L}'’-]+){1,5})(?=\s+(?:domicilio|profesi[oó]n|ocupaci[oó]n|documento\s+de\s+identidad|estado\s+civil))/giu;output.push(...matches(text,seller,1,84).filter(item=>validContractorName(item.value)));return output;
}

export function extractNotarialFields(text:string|NotarialTextPage[],ocrConfidence?:number,source:'DIGITAL'|'OCR'='DIGITAL'):ExtractedField[]{
  if(Array.isArray(text)){
    const perPage=text.map(page=>extractNotarialFields(page.text,page.ocrConfidence,page.source).map(field=>({...field,pageNumber:page.pageNumber})));
    const names=[...new Set(perPage.flatMap(fields=>fields.map(field=>field.fieldName)))];
    return names.map(fieldName=>{
      const candidates:ExtractedField[]=perPage.flatMap(fields=>{const field=fields.find(item=>item.fieldName===fieldName);return field?[field]:[];});
      const withValue=candidates.filter(field=>field.normalizedValue);
      if(!withValue.length)return candidates.find(field=>field.requiresReview)??candidates[0]!;
      const groups=new Map<string,ExtractedField[]>();
      for(const field of withValue){const key=fold(String(field.normalizedValue));groups.set(key,[...(groups.get(key)??[]),field]);}
      const alternatives=[...groups.values()].map(group=>group[0]!.normalizedValue!);const conflict=groups.size>1;
      const selected=[...withValue].sort((left,right)=>Number(left.requiresReview)-Number(right.requiresReview)||(right.ocrConfidence??-1)-(left.ocrConfidence??-1))[0]!;
      const sourceText=withValue.map(field=>`Página ${field.pageNumber??'?'}: ${field.sourceText??field.normalizedValue}`).join('\n');
      const measured=withValue.map(field=>field.ocrConfidence).filter((value):value is number=>typeof value==='number'&&Number.isFinite(value));
      const confidence=measured.length?measured.reduce((sum,value)=>sum+value,0)/measured.length:null;
      return {...selected,rawValue:conflict?null:selected.rawValue,normalizedValue:conflict?null:selected.normalizedValue,pageNumber:conflict?undefined:selected.pageNumber,sourceText,confidence,ocrConfidence:confidence??undefined,extractionConfidence:null,requiresReview:conflict||withValue.some(field=>field.requiresReview),alternatives:conflict?alternatives:[]};
    });
  }
  const normalized=normalizeOcrText(text);
  const kardex=matches(normalized,/(?:\bKARDEX|\bKARDES|\bKARDEZ|\bCODIGO\s+KARDEX)\s*[^\d\n]{0,12}([A-Z]{0,3}-?[0-9OILSBT]{1,8})/gi,1,90,normalizeCode)
    .concat(matches(normalized,/\b[KX]\s*[.:]\s*([0-9OILSBT]{1,8})/gi,1,76,codeValue));
  const minute=matches(normalized,/(?:\bMINUTA|NUMERO\s+DE\s+MINUTA)\s*[^\d\n]{0,12}(\d{1,8})/gi,1,90,value=>value.replace(/^0+(?=\d)/,''))
    .concat(matches(normalized,/\b[MN]\s*[.:-]\s*([0-9OILSBT]{1,8})/gi,1,76,codeValue));
  const folioMatches=[...normalized.matchAll(/\b(foja|fojas|folio|folios)\s*(?:n(?:umero|ro|[º°])?\s*)?[:#.-]?\s*(\d{1,8})(?:\s*(a|hasta|[-–])\s*(\d{1,8}))?/gi)];
  const exactFolios:Candidate[]=[],folioRanges:Candidate[]=[];
  for(const found of folioMatches){const match=found as RegExpMatchArray;const isRange=Boolean(match[4]);const value=isRange?String(match[2])+'-'+String(match[4]):match[2]??'';const start=Math.max(0,(match.index??0)-35),end=(match.index??0)+match[0].length+55;(isRange?folioRanges:exactFolios).push({raw:value,value,sourceText:normalized.slice(start,end),strength:88});}
  const instruments=matches(normalized,/(?:\bESCRITURA(?:\s+P\u00daBLICA)?|\bINSTRUMENTO)\s*[^\d\n]{0,14}(\d{1,8})/giu,1,94,value=>value.replace(/^0+(?=\d)/,''))
    .concat(matches(normalized,/\bE\s*[.:]\s*([0-9OILSBT]{1,8})/gi,1,76,codeValue));
  const explicitDestination=matches(normalized,/(?:NUMERO\s+DE\s+DESTINO|INSTRUMENTO\s+DE\s+DESTINO)\s*[^\d\n]{0,8}(\d{1,8})/gi,1,94,value=>value.replace(/^0+(?=\d)/,''));
  const avField=resolved('unclassifiedAv',matches(normalized,/(?:^|\n)\s*A\s*[.]?\s*V\s*[.:·-]\s*([^\n]{1,40})/gim,1,40));
  const specificTypes=matches(normalized,/\b(poder\s+especial|transferencia\s+vehicular|constitucion\s+de\s+empresa|testamento|acta(?:\s+de\s+[\p{L} ]{1,30})?)\b/giu,1,92,value=>clean(value).toUpperCase());
  const generalTypes=matches(normalized,/\b(escritura(?:\s+p\u00fablica)?)\b/giu,1,72,value=>clean(value).toUpperCase());
  const types=[...specificTypes,...generalTypes];
  const dates=matches(normalized,new RegExp('(?:FECHA\\s*[:#.-]?\\s*|\\bA\\s+LOS\\s+)('+dateSource+')','giu'),1,94,normalizeDate).filter(item=>Boolean(item.value));
  const legalCandidates=matches(normalized,/(\b(?:compraventa(?:\s+de\s+bien\s+inmueble)?|donacion|poder\s+(?:especial|general)|hipoteca|transferencia\s+vehicular|constitucion\s+de\s+empresa|testamento|anticipo\s+de\s+legitima|permuta|mutuo|arrendamiento)\b)/giu,1,90,value=>fold(value).replace(/\s+/g,'-'));
  const contractor=contractorCandidates(normalized);
  const instrument=resolved('instrumentNumber',instruments,ocrConfidence);
  const instrumentType=resolved('instrumentType',types,ocrConfidence);
  const documentClassValue=types.length?'REGISTRO_NOTARIAL':/^\s*MINUTA\b/im.test(normalized)?'MINUTA':null;
  const confidence=typeof ocrConfidence==='number'&&Number.isFinite(ocrConfidence)?Math.max(0,Math.min(100,ocrConfidence)):null;
  const fields:ExtractedField[]=[
    resolved('kardexNumber',kardex,ocrConfidence),resolved('minuteNumber',minute,ocrConfidence),resolved('printedFolio',exactFolios,ocrConfidence),instrument,
    resolved('folioRange',folioRanges,ocrConfidence),resolved('destinationInstrumentNumber',explicitDestination,ocrConfidence),instrumentType,
    resolved('documentDate',dates,ocrConfidence),resolved('legalAct',legalCandidates,ocrConfidence,'CATALOG_MATCH'),resolved('contractor',contractor,ocrConfidence),
    avField,
    {fieldName:'documentClass',rawValue:documentClassValue,normalizedValue:documentClassValue,confidence,ocrConfidence,extractionConfidence:null,requiresReview:!documentClassValue||(typeof ocrConfidence==='number'&&ocrConfidence<45),extractionMethod:'CATALOG_MATCH',alternatives:[]},
  ];
  if(source==='OCR')for(const field of fields)if(field.normalizedValue&&(ocrConfidence===undefined||ocrConfidence<45))field.requiresReview=true;
  return fields;
}export function classifyLegalAct(text:string){const normalized=fold(normalizeOcrText(text));const catalog=[['compraventa',/\bcompraventa(?: de bien inmueble)?\b/],['donacion',/\bdonacion\b/],['poder-especial',/\bpoder especial\b/],['poder-general',/\bpoder general\b/],['hipoteca',/\bhipoteca\b/],['transferencia-vehicular',/\btransferencia vehicular\b/],['constitucion-de-empresa',/\bconstitucion de empresa\b/],['testamento',/\btestamento\b/],['anticipo-de-legitima',/\banticipo de legitima\b/],['permuta',/\bpermuta\b/],['mutuo',/\bmutuo\b/],['arrendamiento',/\barrendamiento\b/]] as const;const alternatives=catalog.filter(([,pattern])=>pattern.test(normalized)).map(([name])=>name);const conflict=alternatives.length>1;return {suggested:alternatives.length===1?alternatives[0]:null,alternatives,requiresReview:conflict||alternatives.length===0};}
export function proposedFilename(contractor:string,kardex:string,label:string,number?:string){const safe=(value:string)=>value.normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/[<>:"/\\|?*]+/g,' ').replace(/\s+/g,' ').trim();const base=[safe(contractor),kardex&&`KARDEX ${safe(kardex)}`,safe(label),number&&safe(number)].filter(Boolean).join(' - ');return `${base||'KARDEX - REVISAR'}.pdf`;}
