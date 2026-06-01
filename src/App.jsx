import { useState, useEffect, useRef, useCallback } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { MaskEditor } from './MaskEditor'
import './App.css'

const MAX_GRID = 200

// ── Zoomable image with wheel zoom + drag pan ────────────────
function ZoomableImage({ src, alt = '', checker = false }) {
  const containerRef = useRef(null)
  const natRef = useRef({ w: 0, h: 0 })
  const [tf, setTf] = useState(null)
  const panning = useRef(false)
  const lastMouse = useRef({ x: 0, y: 0 })

  const computeFit = useCallback(() => {
    const c = containerRef.current
    if (!c || !natRef.current.w) return null
    const cw = c.clientWidth, ch = c.clientHeight
    const { w: iw, h: ih } = natRef.current
    const scale = Math.min(cw / iw, ch / ih) * 0.95
    return { scale, x: (cw - iw * scale) / 2, y: (ch - ih * scale) / 2 }
  }, [])

  const fit = useCallback(() => { const t = computeFit(); if (t) setTf(t) }, [computeFit])

  useEffect(() => { setTf(null); natRef.current = { w: 0, h: 0 } }, [src])

  const onImgLoad = e => {
    natRef.current = { w: e.target.naturalWidth, h: e.target.naturalHeight }
    fit()
  }

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const handler = e => {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2
      const rect = el.getBoundingClientRect()
      const cx = e.clientX - rect.left, cy = e.clientY - rect.top
      setTf(prev => {
        if (!prev) return prev
        const ns = Math.max(0.05, Math.min(64, prev.scale * factor))
        const r = ns / prev.scale
        return { scale: ns, x: cx - (cx - prev.x) * r, y: cy - (cy - prev.y) * r }
      })
    }
    el.addEventListener('wheel', handler, { passive: false })
    return () => el.removeEventListener('wheel', handler)
  }, [])

  const zoomBy = factor => {
    const c = containerRef.current
    if (!c) return
    const cx = c.clientWidth / 2, cy = c.clientHeight / 2
    setTf(prev => {
      if (!prev) return prev
      const ns = Math.max(0.05, Math.min(64, prev.scale * factor))
      const r = ns / prev.scale
      return { scale: ns, x: cx - (cx - prev.x) * r, y: cy - (cy - prev.y) * r }
    })
  }

  const onDown = e => { if (e.button !== 0) return; panning.current = true; lastMouse.current = { x: e.clientX, y: e.clientY } }
  const onMove = e => {
    if (!panning.current) return
    const dx = e.clientX - lastMouse.current.x, dy = e.clientY - lastMouse.current.y
    lastMouse.current = { x: e.clientX, y: e.clientY }
    setTf(prev => prev ? { ...prev, x: prev.x + dx, y: prev.y + dy } : prev)
  }
  const onUp = () => { panning.current = false }

  const zoomPct = tf ? Math.round(tf.scale * 100) : 100

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      <div
        ref={containerRef}
        className={checker ? 'checker' : ''}
        style={{ width: '100%', height: '100%', overflow: 'hidden', cursor: 'grab', position: 'relative' }}
        onMouseDown={onDown}
        onMouseMove={onMove}
        onMouseUp={onUp}
        onMouseLeave={onUp}
      >
        {src && (
          <img
            key={src}
            src={src}
            alt={alt}
            onLoad={onImgLoad}
            draggable={false}
            style={tf ? {
              position: 'absolute', left: 0, top: 0,
              transform: `translate(${tf.x}px,${tf.y}px) scale(${tf.scale})`,
              transformOrigin: '0 0',
              imageRendering: tf.scale >= 1.5 ? 'pixelated' : 'auto',
              userSelect: 'none', pointerEvents: 'none',
            } : {
              position: 'absolute', maxWidth: '95%', maxHeight: '95%',
              top: '50%', left: '50%', transform: 'translate(-50%,-50%)',
            }}
          />
        )}
        {!src && <div className="empty-state" style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{alt || '—'}</div>}
      </div>
      {tf && (
        <div className="zoom-bar">
          <button className="zoom-btn" onClick={() => zoomBy(1 / 1.25)}>−</button>
          <span className="zoom-pct">{zoomPct}%</span>
          <button className="zoom-btn" onClick={() => zoomBy(1.25)}>+</button>
          <button className="zoom-btn zoom-fit" onClick={fit} title="Encaixar">⊡</button>
        </div>
      )}
    </div>
  )
}

function Checker({ children, className = '' }) {
  return <div className={`checker ${className}`}>{children}</div>
}

function ThumbGrid({ images, selected, onSelect, emptyMsg }) {
  if (images.length === 0)
    return <div className="empty-state">{emptyMsg}</div>
  return (
    <div className="thumb-grid">
      {images.map((img, i) => (
        <div
          key={img.path}
          className={`thumb-item ${selected === i ? 'selected' : ''}`}
          onClick={() => onSelect(i)}
        >
          <Checker className="thumb-checker">
            <img src={img.thumbnail} alt="" />
          </Checker>
          <span className="thumb-name" title={img.path.split(/[\\/]/).pop()}>
            {img.path.split(/[\\/]/).pop()}
          </span>
        </div>
      ))}
    </div>
  )
}

function SideSection({ label, children }) {
  return (
    <div className="side-section">
      {label && <div className="side-label">{label}</div>}
      {children}
    </div>
  )
}

function PathRow({ value, placeholder, onPick, isFile }) {
  const name = value ? value.split(/[\\/]/).pop() || value : ''
  return (
    <div className="path-row">
      <span className="path-text" title={value}>{value ? name : placeholder}</span>
      <button className="btn-pick" onClick={onPick}>{isFile ? '📄' : '📁'}</button>
    </div>
  )
}

export default function App() {
  const [inputFolder, setInputFolder] = useState('')
  const [maskPath, setMaskPath] = useState('')
  const [outputFolder, setOutputFolder] = useState('')

  const [inputImages, setInputImages] = useState([])
  const [outputImages, setOutputImages] = useState([])
  const [maskB64, setMaskB64] = useState(null)
  const [maskFullB64, setMaskFullB64] = useState(null)
  const [selectedFullB64, setSelectedFullB64] = useState(null)

  const [selectedIdx, setSelectedIdx] = useState(0)
  const [previewB64, setPreviewB64] = useState(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [editorDims, setEditorDims] = useState({ w: 800, h: 600 })

  const [invert, setInvert] = useState(false)
  const [tab, setTab] = useState('input')
  const [processing, setProcessing] = useState(false)
  const [progress, setProgress] = useState({ current: 0, total: 0, filename: '' })
  const [result, setResult] = useState(null)

  const previewAbort = useRef(false)

  // load input thumbnails
  useEffect(() => {
    if (!inputFolder) return
    setInputImages([])
    setResult(null)
    let cancelled = false
    ;(async () => {
      try {
        const paths = await invoke('list_pngs', { folder: inputFolder })
        const imgs = []
        for (const path of paths.slice(0, MAX_GRID)) {
          if (cancelled) break
          const b64 = await invoke('get_image_thumbnail', { path, maxSize: 160 })
          imgs.push({ path, thumbnail: `data:image/png;base64,${b64}` })
        }
        if (!cancelled) {
          setInputImages(imgs)
          setSelectedIdx(0)
          if (imgs.length > 0) {
            invoke('get_image_info', { path: imgs[0].path })
              .then(info => setEditorDims({ w: info.width, h: info.height }))
              .catch(console.error)
          }
        }
      } catch (e) { console.error(e) }
    })()
    return () => { cancelled = true }
  }, [inputFolder])

  // load mask preview (thumbnail for MaskEditor ref, full-res for template tab)
  useEffect(() => {
    if (!maskPath) return
    invoke('get_image_base64', { path: maskPath })
      .then(b64 => setMaskB64(`data:image/png;base64,${b64}`))
      .catch(console.error)
    invoke('get_image_base64_full', { path: maskPath })
      .then(b64 => setMaskFullB64(`data:image/png;base64,${b64}`))
      .catch(console.error)
  }, [maskPath])

  // load full-res selected image for preview tab
  useEffect(() => {
    const img = inputImages[selectedIdx]
    if (!img) { setSelectedFullB64(null); return }
    invoke('get_image_base64_full', { path: img.path })
      .then(b64 => setSelectedFullB64(`data:image/png;base64,${b64}`))
      .catch(console.error)
  }, [selectedIdx, inputImages])

  // generate preview on selection or mask change
  useEffect(() => {
    const img = inputImages[selectedIdx]
    if (!img || !maskPath) { setPreviewB64(null); return }
    previewAbort.current = true
    setPreviewLoading(true)
    setPreviewB64(null)
    const abortKey = {}
    previewAbort.current = abortKey
    invoke('preview_masked', { inputPath: img.path, maskPath, invert })
      .then(b64 => {
        if (previewAbort.current !== abortKey) return
        setPreviewB64(`data:image/png;base64,${b64}`)
      })
      .catch(console.error)
      .finally(() => {
        if (previewAbort.current === abortKey) setPreviewLoading(false)
      })
  }, [selectedIdx, maskPath, inputImages, invert])

  const selectInput = async () => {
    const path = await invoke('pick_folder')
    if (path) setInputFolder(path)
  }

  const selectMask = async () => {
    const path = await invoke('pick_file')
    if (path) setMaskPath(path)
  }

  const selectOutput = async () => {
    const path = await invoke('pick_folder')
    if (path) setOutputFolder(path)
  }

  const process = async () => {
    if (!inputFolder || !maskPath || !outputFolder) return
    setProcessing(true)
    setResult(null)
    setOutputImages([])
    setProgress({ current: 0, total: 0, filename: '' })

    const unlisten = await listen('progress', e => setProgress(e.payload))
    try {
      const r = await invoke('process_all', { inputFolder, maskPath, outputFolder, invert })
      setResult(r)

      const paths = await invoke('list_pngs', { folder: outputFolder })
      const imgs = []
      for (const path of paths.slice(0, MAX_GRID)) {
        const b64 = await invoke('get_image_thumbnail', { path, maxSize: 160 })
        imgs.push({ path, thumbnail: `data:image/png;base64,${b64}` })
      }
      setOutputImages(imgs)
      setTab('output')
    } catch (e) {
      console.error(e)
    } finally {
      unlisten()
      setProcessing(false)
    }
  }

  const canProcess = !!(inputFolder && maskPath && outputFolder && inputImages.length > 0 && !processing)
  const pct = progress.total ? Math.round((progress.current / progress.total) * 100) : 0

  return (
    <div className="app">
      <header className="topbar">
        <span className="logo">PNG Mask Cutter</span>
        <span className="logo-sub">corte por máscara alpha</span>
      </header>

      <div className="layout">
        <aside className="sidebar">
          <SideSection label="Pasta de entrada (X)">
            <PathRow value={inputFolder} placeholder="Nenhuma pasta" onPick={selectInput} />
            {inputImages.length > 0 && <small className="hint">{inputImages.length} PNG(s)</small>}
          </SideSection>

          <SideSection label="PNG Molde (Y)">
            <PathRow value={maskPath} placeholder="Nenhum arquivo" onPick={selectMask} isFile />
          </SideSection>

          <SideSection label="Pasta de saída">
            <PathRow value={outputFolder} placeholder="Nenhuma pasta" onPick={selectOutput} />
          </SideSection>

          <SideSection label="Modo de corte">
            <label className="toggle-row" onClick={() => setInvert(v => !v)}>
              <div className={`toggle ${invert ? 'on' : ''}`}>
                <div className="toggle-knob" />
              </div>
              <span className="toggle-label">
                {invert ? 'Invertido — remove o shape' : 'Normal — recorta no shape'}
              </span>
            </label>
          </SideSection>

          <SideSection>
            <button className="btn-process" disabled={!canProcess} onClick={process}>
              {processing ? 'Processando…' : 'Processar tudo'}
            </button>

            {(processing || (result && progress.total > 0)) && (
              <div className="progress-wrap">
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${pct}%` }} />
                </div>
                <small className="hint">
                  {progress.current}/{progress.total}
                  {progress.filename ? ` — ${progress.filename}` : ''}
                </small>
              </div>
            )}

            {result && (
              <div className="result-box">
                <span className="ok">✓ {result.processed} arquivo(s) salvo(s)</span>
                {result.errors.length > 0 && (
                  <div className="err-list">
                    {result.errors.map((e, i) => <div key={i} className="err">{e}</div>)}
                  </div>
                )}
                {outputFolder && (
                  <button className="btn-open" onClick={() => invoke('open_in_explorer', { path: outputFolder })}>
                    Abrir pasta de saída
                  </button>
                )}
              </div>
            )}
          </SideSection>
        </aside>

        <main className="main">
          <div className="tabs">
            {[
              { id: 'input',    label: `Entrada (${inputImages.length})` },
              { id: 'template', label: 'Molde' },
              { id: 'preview',  label: 'Preview' },
              { id: 'draw',     label: '✏ Criar Molde' },
              { id: 'output',   label: `Saída (${outputImages.length})` },
            ].map(t => (
              <button
                key={t.id}
                className={`tab-btn ${tab === t.id ? 'active' : ''}`}
                onClick={() => setTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          {/* Scrollable grid tabs */}
          <div className="tab-content" style={{ display: ['input', 'output'].includes(tab) ? undefined : 'none' }}>
            {tab === 'input' && (
              <ThumbGrid
                images={inputImages}
                selected={selectedIdx}
                onSelect={i => { setSelectedIdx(i); setTab('preview') }}
                emptyMsg="Selecione a pasta de entrada para visualizar os PNGs"
              />
            )}
            {tab === 'output' && (
              <ThumbGrid
                images={outputImages}
                selected={-1}
                onSelect={() => {}}
                emptyMsg="Processe os arquivos para ver os resultados aqui"
              />
            )}
          </div>

          {/* Template tab — full height, zoomable */}
          <div style={{ flex: 1, display: tab === 'template' ? 'flex' : 'none', overflow: 'hidden', minHeight: 0 }}>
            {maskFullB64
              ? <ZoomableImage src={maskFullB64} alt="Molde" checker />
              : <div className="empty-state" style={{ width: '100%' }}>Selecione o PNG molde</div>
            }
          </div>

          {/* Preview tab — full height, zoomable */}
          <div style={{ flex: 1, display: tab === 'preview' ? 'flex' : 'none', flexDirection: 'column', overflow: 'hidden', minHeight: 0 }}>
            <div className="before-after" style={{ flex: 1, minHeight: 0, padding: '8px 12px 0' }}>
              <div className="ba-item" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span className="ba-label">Original</span>
                <div style={{ flex: 1, minHeight: 0, borderRadius: 8, overflow: 'hidden' }}>
                  <ZoomableImage
                    src={selectedFullB64}
                    alt="Selecione uma imagem de entrada"
                    checker
                  />
                </div>
              </div>
              <div className="ba-arrow" style={{ flexShrink: 0 }}>→</div>
              <div className="ba-item" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span className="ba-label">Com máscara</span>
                <div style={{ flex: 1, minHeight: 0, borderRadius: 8, overflow: 'hidden', position: 'relative' }}>
                  {previewLoading
                    ? <div className="checker" style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><div className="spinner" /></div>
                    : <ZoomableImage
                        src={previewB64}
                        alt="Selecione entrada e molde"
                        checker
                      />
                  }
                </div>
              </div>
            </div>
            {inputImages.length > 0 && (
              <div className="strip" style={{ padding: '6px 12px' }}>
                {inputImages.map((img, i) => (
                  <div
                    key={img.path}
                    className={`strip-item ${selectedIdx === i ? 'selected' : ''}`}
                    onClick={() => setSelectedIdx(i)}
                  >
                    <img src={img.thumbnail} alt="" />
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Always mounted — preserves drawing state between tab switches */}
          <div style={{ flex: 1, display: tab === 'draw' ? 'flex' : 'none', flexDirection: 'column', overflow: 'hidden', minHeight: 0, padding: '12px 12px 6px' }}>
            <MaskEditor
              onMaskSaved={(path) => {
                setMaskPath(path)
                invoke('get_image_base64', { path })
                  .then(b64 => setMaskB64(`data:image/png;base64,${b64}`))
                  .catch(console.error)
                invoke('get_image_base64_full', { path })
                  .then(b64 => setMaskFullB64(`data:image/png;base64,${b64}`))
                  .catch(console.error)
                setTab('template')
              }}
            />
          </div>
        </main>
      </div>
    </div>
  )
}
