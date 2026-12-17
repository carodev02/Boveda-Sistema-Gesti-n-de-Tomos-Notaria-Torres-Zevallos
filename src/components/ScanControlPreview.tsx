import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Columns2, RotateCcw, RotateCw, Trash2, Undo2, X } from 'lucide-react';
import { generateTemporaryCleanPdf, needsPdfRewrite } from '../services/scanPdf';

type LocalPage = { id: string; originalPageNumber: number; currentOrder: number; rotation: number; excluded: boolean };

export function ScanControlPreview({ file, pages, onBack, onCancel, onContinue }: {
  file: File;
  pages: number;
  onBack: () => void;
  onCancel: () => void;
  onContinue: (clean: File) => void | Promise<void>;
}) {
  const url = useMemo(() => URL.createObjectURL(file), [file]);
  const [selected, setSelected] = useState(0);
  const [compare, setCompare] = useState(false);
  const [working, setWorking] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [processedUrl, setProcessedUrl] = useState('');
  const [error, setError] = useState('');
  const [rows, setRows] = useState<LocalPage[]>(() => Array.from({ length: pages }, (_, index) => ({
    id: crypto.randomUUID(), originalPageNumber: index + 1, currentOrder: index, rotation: 0, excluded: false,
  })));

  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  useEffect(() => () => { if (processedUrl) URL.revokeObjectURL(processedUrl); }, [processedUrl]);

  const active = rows[selected] ?? rows[0];
  const blocked = working || cancelling;
  const processedPageCount = rows.filter(row => !row.excluded).length;
  const processedPage = Math.max(1, Math.min(processedPageCount,
    rows.slice(0, selected + 1).filter(row => !row.excluded).length || 1));

  function discardProcessedPreview() {
    setCompare(false);
    setProcessedUrl(current => {
      if (current) URL.revokeObjectURL(current);
      return '';
    });
  }

  function update(change: Partial<LocalPage>) {
    discardProcessedPreview();
    setRows(current => current.map((row, index) => index === selected ? { ...row, ...change } : row));
  }

  function move(delta: number) {
    const target = selected + delta;
    if (target < 0 || target >= rows.length) return;
    discardProcessedPreview();
    setRows(current => {
      const next = [...current];
      [next[selected], next[target]] = [next[target], next[selected]];
      return next.map((row, index) => ({ ...row, currentOrder: index }));
    });
    setSelected(target);
  }

  async function toggleCompare() {
    if (compare) {
      setCompare(false);
      return;
    }
    setWorking(true);
    setError('');
    try {
      const bytes = await generateTemporaryCleanPdf(file, rows);
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const preview = URL.createObjectURL(new Blob([buffer], { type: 'application/pdf' }));
      setProcessedUrl(preview);
      setCompare(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No se pudo preparar la comparación del PDF.');
    } finally {
      setWorking(false);
    }
  }

  async function generate() {
    setWorking(true);
    setError('');
    try {
      if (!needsPdfRewrite(rows)) {
        await onContinue(file);
        return;
      }
      const bytes = await generateTemporaryCleanPdf(file, rows);
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      await onContinue(new File([buffer], 'document-clean.pdf', { type: 'application/pdf' }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No se pudo preparar el PDF.');
    } finally {
      setWorking(false);
    }
  }

  function cancel() {
    setCancelling(true);
    onCancel();
  }

  return <>
    <section className="card qualityCard phaseThreePreview">
      <div className="stepHeading"><span>2</span><h2 className="section-title">Control previo</h2></div>
      <p className="qualityFile">{file.name} · {processedPageCount} de {pages} páginas{error && <span className="scanPreviewError" role="alert"> · {error}</span>}</p>
      <div className="phaseThreeLayout">
        <div className="qualityThumbs" aria-label="Páginas del documento">
          {rows.map((row, index) => <button
            type="button"
            disabled={blocked}
            key={row.id}
            className={`qualityThumb ${index === selected ? 'active' : ''} ${row.excluded ? 'excluded' : ''}`}
            aria-current={index === selected ? 'page' : undefined}
            onClick={() => setSelected(index)}
          >
            <span>Página {row.originalPageNumber}</span>
            <small>{row.excluded ? 'Eliminada' : row.rotation ? `${row.rotation}°` : 'Lista'}</small>
          </button>)}
        </div>
        <div className={`qualityPreview comparison-${compare}`}>
          {!confirming && <>
            <iframe key={`original-${active?.originalPageNumber ?? 1}`} title="PDF original" src={`${url}#page=${active?.originalPageNumber ?? 1}`} />
            {compare && processedUrl && <iframe key={`processed-${processedPage}`} title="PDF con los cambios preparados" src={`${processedUrl}#page=${processedPage}`} />}
          </>}
        </div>
        <aside className="previewTools">
          <h3>Herramientas</h3>
          <button type="button" className="btn" disabled={blocked || !active} onClick={() => update({ rotation: (active.rotation + 270) % 360 })}><RotateCcw />Rotar izquierda</button>
          <button type="button" className="btn" disabled={blocked || !active} onClick={() => update({ rotation: (active.rotation + 90) % 360 })}><RotateCw />Rotar derecha</button>
          <button type="button" className="btn" disabled={blocked || !processedPageCount} onClick={toggleCompare}><Columns2 />{working ? 'Preparando comparación…' : compare ? 'Ocultar comparación' : 'Comparar original'}</button>
          <button type="button" className="btn" disabled={blocked || selected === 0} onClick={() => move(-1)}><ArrowUp />Mover arriba</button>
          <button type="button" className="btn" disabled={blocked || selected === rows.length - 1} onClick={() => move(1)}><ArrowDown />Mover abajo</button>
          <button type="button" className="btn" disabled={blocked || !active} onClick={() => update({ excluded: !active.excluded })}>{active?.excluded ? <Undo2 /> : <Trash2 />}{active?.excluded ? 'Restaurar página' : 'Eliminar página'}</button>
          <button type="button" className="btn" disabled={blocked || !active || (!active.rotation && !active.excluded)} onClick={() => update({ rotation: 0, excluded: false })}><Undo2 />Restaurar cambios</button>
          <small>Los cambios se aplican al PDF que continúa. El original permanece intacto.</small>
        </aside>
      </div>
      <footer className="qualityActions">
        <button type="button" className="btn" disabled={blocked} onClick={() => setConfirming(true)}><X />{cancelling ? 'Cancelando…' : 'Cancelar'}</button>
        <button type="button" className="btn" disabled={blocked} onClick={onBack}>Regresar</button>
        <button type="button" className="btn primary" disabled={blocked || rows.every(row => row.excluded)} onClick={generate}>{working ? 'Generando PDF…' : 'Continuar'}</button>
      </footer>
    </section>
    {confirming && <div role="dialog" aria-modal="true" aria-labelledby="cancel-title" className="scanCancelOverlay">
      <section className="card">
        <h2 id="cancel-title">Cancelar documento</h2>
        <p>¿Está seguro de que desea cancelar este documento? Los cambios realizados en el Control previo se perderán.</p>
        <footer>
          <button type="button" className="btn" disabled={cancelling} onClick={() => setConfirming(false)}>Volver</button>
          <button type="button" className="btn" disabled={cancelling} onClick={cancel}>{cancelling ? 'Cancelando…' : 'Cancelar documento'}</button>
        </footer>
      </section>
    </div>}
  </>;
}
