import {createWorker,PSM} from 'tesseract.js';
import * as pdfjs from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import spaDataUrl from '@tesseract.js-data/spa/4.0.0_best_int/spa.traineddata.gz?url';
import type {PdfDocumentEvidence} from '../domain/document-domain';
import {classifyLegalAct,extractNotarialFields,extractSpatialHistoricalFields,type NotarialTextPage,type SpatialOcrWord} from './ocrExtraction';

pdfjs.GlobalWorkerOptions.workerSrc=pdfWorkerUrl;

const MIN_DIGITAL_TEXT_CHARACTERS=80;

function hasSufficientDigitalText(text:string){
  const compact=text.replace(/\s/g,'');
  const meaningful=[...compact].filter(character=>/[\p{L}\p{N}]/u.test(character)).length;
  return compact.length>=MIN_DIGITAL_TEXT_CHARACTERS&&meaningful/Math.max(compact.length,1)>=.45;
}

function pageError(pageNumber:number,error:unknown){
  const detail=error instanceof Error?error.message:String(error);
  return `Página ${pageNumber}: ${detail.slice(0,240)}`;
}

function mergePageText(digitalText:string,ocrText:string){
  const digital=digitalText.trim(),ocr=ocrText.trim();
  if(!digital)return ocr;
  if(!ocr)return digital;
  const normalize=(value:string)=>value.toLocaleLowerCase('es-PE').replace(/\s+/g,' ').trim();
  const normalizedDigital=normalize(digital),normalizedOcr=normalize(ocr);
  if(normalizedOcr.includes(normalizedDigital))return ocr;
  if(normalizedDigital.includes(normalizedOcr))return digital;
  return `${digital}\n${ocr}`;
}

function wordsFromBlocks(blocks:Awaited<ReturnType<Awaited<ReturnType<typeof createWorker>>['recognize']>>['data']['blocks'],pageNumber:number):SpatialOcrWord[]{
  const words:SpatialOcrWord[]=[];
  for(const block of blocks??[])for(const paragraph of block.paragraphs)for(const line of paragraph.lines)for(const word of line.words){
    words.push({text:word.text,confidence:word.confidence,pageNumber,x0:word.bbox.x0,y0:word.bbox.y0,x1:word.bbox.x1,y1:word.bbox.y1});
  }
  return words;
}

async function readBinaryVariant(worker:Awaited<ReturnType<typeof createWorker>>,canvas:HTMLCanvasElement,pageNumber:number){
  const binary=document.createElement('canvas');binary.width=canvas.width;binary.height=canvas.height;
  try{
    const context=binary.getContext('2d');
    if(!context)return undefined;
    context.drawImage(canvas,0,0);
    const pixels=context.getImageData(0,0,binary.width,binary.height);
    for(let offset=0;offset<pixels.data.length;offset+=4){
      const gray=(pixels.data[offset]!+pixels.data[offset+1]!+pixels.data[offset+2]!)/3;
      const value=gray<205?0:255;
      pixels.data[offset]=value;pixels.data[offset+1]=value;pixels.data[offset+2]=value;
    }
    context.putImageData(pixels,0,0);
    await worker.setParameters({tessedit_pageseg_mode:PSM.SPARSE_TEXT,tessedit_char_whitelist:'ABCDEFGHIJKLMNOPQRSTUVWXYZÁÉÍÓÚ.°º:-0123456789 '});
    const result=await worker.recognize(binary,{}, {blocks:true,text:true});
    return {text:result.data.text,confidence:result.data.confidence,words:wordsFromBlocks(result.data.blocks,pageNumber)};
  }finally{
    await worker.setParameters({tessedit_pageseg_mode:PSM.AUTO,tessedit_char_whitelist:''}).catch(()=>undefined);
    binary.width=1;binary.height=1;
  }
}

export async function readPdfEvidence(file:File,onProgress?:(page:number,total:number,mode:'TEXT'|'OCR')=>void):Promise<PdfDocumentEvidence>{
  const analyzedAt=new Date().toISOString();
  try{
    if(file.type&&file.type!=='application/pdf'&&!file.name.toLowerCase().endsWith('.pdf'))throw new Error('El archivo seleccionado no es PDF.');
    const bytes=new Uint8Array(await file.arrayBuffer());
    if(new TextDecoder('latin1').decode(bytes.slice(0,5))!=='%PDF-')throw new Error('La cabecera del archivo no corresponde a un PDF válido.');
    const pdfDocument=await pdfjs.getDocument({data:bytes}).promise;
    if(!pdfDocument.numPages)throw new Error('El PDF no contiene páginas.');

    const pageTexts:string[]=Array.from({length:pdfDocument.numPages},()=>''),ocrPages:number[]=[],errors:string[]=[];
    for(let pageNumber=1;pageNumber<=pdfDocument.numPages;pageNumber++){
      onProgress?.(pageNumber,pdfDocument.numPages,'TEXT');
      try{
        const page=await pdfDocument.getPage(pageNumber);const content=await page.getTextContent();
        const text=content.items.map(item=>'str' in item?item.str:'').join(' ').trim();
        pageTexts[pageNumber-1]=text;
        if(!hasSufficientDigitalText(text))ocrPages.push(pageNumber);
      }catch(error){
        errors.push(pageError(pageNumber,`No se pudo extraer el texto digital: ${error instanceof Error?error.message:String(error)}`));
        ocrPages.push(pageNumber);
      }
    }

    let usedOcr=false;const confidences:number[]=[],pageConfidence=new Map<number,number>(),spatialWords:SpatialOcrWord[]=[];
    if(ocrPages.length){
      usedOcr=true;
      let worker:Awaited<ReturnType<typeof createWorker>>|undefined;
      try{
        const langPath=spaDataUrl.slice(0,spaDataUrl.lastIndexOf('/'));
        worker=await createWorker('spa',undefined,{langPath});
      }catch(error){
        for(const pageNumber of ocrPages)errors.push(pageError(pageNumber,`No se pudo iniciar Tesseract: ${error instanceof Error?error.message:String(error)}`));
      }
      if(worker){
        try{
          for(const pageNumber of ocrPages){
            onProgress?.(pageNumber,pdfDocument.numPages,'OCR');
            let canvas:HTMLCanvasElement|undefined;
            try{
              const page=await pdfDocument.getPage(pageNumber);const viewport=page.getViewport({scale:3});
              canvas=document.createElement('canvas');canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
              const context=canvas.getContext('2d');if(!context)throw new Error('El navegador no pudo preparar la página para OCR.');
              context.filter='grayscale(1) contrast(1.35)';
              await page.render({canvas,canvasContext:context,viewport}).promise;
              await worker.setParameters({tessedit_pageseg_mode:PSM.AUTO,tessedit_char_whitelist:''});
              const recognized=await worker.recognize(canvas,{}, {blocks:true,text:true});
              let pageText=recognized.data.text.trim();const pageConfidences=[recognized.data.confidence];
              confidences.push(recognized.data.confidence);
              spatialWords.push(...wordsFromBlocks(recognized.data.blocks,pageNumber));

              // The sparse, high-contrast pass helps recover marginal labels and
              // serials. Run it on every page that needed OCR, not only page 1.
              try{
                const binary=await readBinaryVariant(worker,canvas,pageNumber);
                if(binary){
                  if(binary.text.trim())pageText=[pageText,binary.text.trim()].filter(Boolean).join('\n');
                  if(binary.text.trim()){confidences.push(binary.confidence);pageConfidences.push(binary.confidence);}
                  spatialWords.push(...(binary?.words??[]));
                }
              }catch(error){errors.push(pageError(pageNumber,`Falló la lectura alternativa: ${error instanceof Error?error.message:String(error)}`));}

              // Preserve the embedded text as a fallback if OCR returned no
              // useful content for a page that had some digital text.
              if(pageText)pageTexts[pageNumber-1]=mergePageText(pageTexts[pageNumber-1]??'',pageText);
              if(pageConfidences.length)pageConfidence.set(pageNumber,pageConfidences.reduce((sum,value)=>sum+value,0)/pageConfidences.length);
            }catch(error){
              errors.push(pageError(pageNumber,`Falló el OCR: ${error instanceof Error?error.message:String(error)}`));
            }finally{if(canvas){canvas.width=1;canvas.height=1}}
          }
        }finally{await worker.terminate().catch(error=>{errors.push(`Tesseract: no se pudo cerrar el worker: ${String(error).slice(0,200)}`)})}
      }
    }

    const spatialByPage=new Map<number,string>();
    for(const pageNumber of new Set(spatialWords.map(word=>word.pageNumber))){const spatial=extractSpatialHistoricalFields(spatialWords.filter(word=>word.pageNumber===pageNumber));const spatialText=[spatial.kardexNumber?`K. ${spatial.kardexNumber}`:'',spatial.instrumentNumber?`E. ${spatial.instrumentNumber}`:'',spatial.minuteNumber?`M. ${spatial.minuteNumber}`:'',spatial.printedFolio?`FOJA ${spatial.printedFolio}`:'',spatial.unclassifiedAv?`A.V. ${spatial.unclassifiedAv}`:''].filter(Boolean).join('\n');if(spatialText)spatialByPage.set(pageNumber,spatialText);}
    const spatialText=[...spatialByPage.values()].join('\n');
    const fullText=[...pageTexts,spatialText?'MARCAS_LATERALES\n'+spatialText:''].filter(Boolean).join('\n');
    const notarialPages:NotarialTextPage[]=pageTexts.map((text,index)=>({pageNumber:index+1,text,source:ocrPages.includes(index+1)?'OCR':'DIGITAL',ocrConfidence:pageConfidence.get(index+1)}));
    for(const [spatialPage,pageText] of spatialByPage){const target=notarialPages[spatialPage-1];if(target){target.text=[target.text,pageText].filter(Boolean).join('\n');target.source='OCR';}}
    const extracted=extractNotarialFields(notarialPages);const fields:PdfDocumentEvidence['fields']={};
    for(const item of extracted)if(item.normalizedValue)fields[item.fieldName as keyof PdfDocumentEvidence['fields']]=item.normalizedValue;
    const legalAct=classifyLegalAct(fullText).suggested??undefined;
    return{analysisVersion:6,status:usedOcr?'OCR_COMPLETED':'TEXT_EXTRACTED',pageCount:pdfDocument.numPages,textCharacters:fullText.replace(/\s/g,'').length,usedOcr,analyzedAt,fields,legalAct,averageConfidence:confidences.length?Math.round(confidences.reduce((sum,value)=>sum+value,0)/confidences.length):undefined,error:errors.length?errors.join(' | '):undefined};
  }catch(error){return{analysisVersion:6,status:'ERROR',pageCount:0,textCharacters:0,usedOcr:false,analyzedAt,fields:{},error:error instanceof Error?error.message:'No se pudo leer el PDF.'}}
}
