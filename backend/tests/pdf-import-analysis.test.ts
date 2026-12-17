import {afterEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({getDocument:vi.fn(),createWorker:vi.fn()}));
vi.mock('pdfjs-dist',()=>({GlobalWorkerOptions:{},getDocument:mocks.getDocument}));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url',()=>({default:'pdf-worker.js'}));
vi.mock('@tesseract.js-data/spa/4.0.0_best_int/spa.traineddata.gz?url',()=>({default:'spa.traineddata.gz'}));
vi.mock('tesseract.js',()=>({createWorker:mocks.createWorker,PSM:{AUTO:3,SPARSE_TEXT:11}}));

import {readPdfEvidence} from '../../src/services/pdfImportAnalysis';

function makeCanvas(){
  const canvas={width:0,height:0,pageNumber:0,getContext:vi.fn()} as unknown as HTMLCanvasElement&{pageNumber:number};
  const context={
    canvas,
    filter:'',
    drawImage(source:HTMLCanvasElement&{pageNumber:number}){canvas.pageNumber=source.pageNumber},
    getImageData:()=>({data:new Uint8ClampedArray([255,255,255,255])}),
    putImageData:vi.fn(),
  };
  vi.mocked(canvas.getContext).mockReturnValue(context as unknown as CanvasRenderingContext2D);
  return canvas;
}

function makeMixedPdf(){
  const digital='DOCUMENTO DIGITAL CON INFORMACION SUFICIENTE '.repeat(3);
  const texts=[digital,'','MINUTA NUMERO 77','',digital];
  const pages=texts.map((text,index)=>({
    getTextContent:vi.fn(async()=>({items:text?[{str:text}]:[]})),
    getViewport:vi.fn(()=>({width:100,height:140})),
    render:vi.fn(({canvasContext}:{canvasContext:CanvasRenderingContext2D&{canvas:HTMLCanvasElement&{pageNumber:number}}})=>{
      canvasContext.canvas.pageNumber=index+1;
      return {promise:Promise.resolve()};
    }),
  }));
  mocks.getDocument.mockReturnValue({promise:Promise.resolve({numPages:pages.length,getPage:vi.fn(async(pageNumber:number)=>pages[pageNumber-1])})});
  return pages;
}

afterEach(()=>{vi.clearAllMocks();vi.unstubAllGlobals()});

describe('readPdfEvidence mixed PDF pages',()=>{
  it('OCRs only scanned and text-sparse pages, including every page needing OCR',async()=>{
    const pages=makeMixedPdf();
    const canvases:ReturnType<typeof makeCanvas>[]=[];
    vi.stubGlobal('document',{createElement:vi.fn(()=>{const canvas=makeCanvas();canvases.push(canvas);return canvas})});
    const recognize=vi.fn(async(_canvas:HTMLCanvasElement&{pageNumber:number})=>({data:{text:'KARDEX 302',confidence:90,blocks:[]}}));
    mocks.createWorker.mockResolvedValue({recognize,setParameters:vi.fn(async()=>undefined),terminate:vi.fn(async()=>undefined)});
    const progress:Array<[number,number,string]>=[];

    const result=await readPdfEvidence(new File([new Uint8Array([37,80,68,70,45])],'mixto.pdf',{type:'application/pdf'}),(page,total,mode)=>progress.push([page,total,mode]));

    expect(pages.map(page=>page.getTextContent)).toHaveLength(5);
    expect(recognize.mock.calls.map(([canvas])=>canvas.pageNumber)).toEqual([2,2,3,3,4,4]);
    expect(canvases).toHaveLength(6);
    expect(result.pageCount).toBe(5);
    expect(result.usedOcr).toBe(true);
    expect(result.status).toBe('OCR_COMPLETED');
    expect(result.fields.kardexNumber).toBe('302');
    expect(result.fields.minuteNumber).toBe('77');
    expect(result.textCharacters).toBeGreaterThan(0);
    expect(progress.filter(([, ,mode])=>mode==='OCR').map(([page])=>page)).toEqual([2,3,4]);
  });

  it('retains digital text and reports a per-page OCR failure without aborting the PDF',async()=>{
    makeMixedPdf();
    vi.stubGlobal('document',{createElement:vi.fn(()=>makeCanvas())});
    const recognize=vi.fn(async(canvas:HTMLCanvasElement&{pageNumber:number})=>{
      if(canvas.pageNumber===2)throw new Error('OCR page 2 failed');
      return {data:{text:'KARDEX 303',confidence:90,blocks:[]}};
    });
    mocks.createWorker.mockResolvedValue({recognize,setParameters:vi.fn(async()=>undefined),terminate:vi.fn(async()=>undefined)});

    const result=await readPdfEvidence(new File([new Uint8Array([37,80,68,70,45])],'mixto.pdf',{type:'application/pdf'}));

    expect(result.status).toBe('OCR_COMPLETED');
    expect(result.pageCount).toBe(5);
    expect(result.error).toMatch(/P.gina 2: Fall. el OCR/);
    expect(result.textCharacters).toBeGreaterThan(0);
    expect(result.fields.kardexNumber).toBe('303');
  });
});
