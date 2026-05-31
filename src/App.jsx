import { useState, useEffect, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { MaskEditor } from './MaskEditor'
import './App.css'

const MAX_GRID = 200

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

  // load mask preview
  useEffect(() => {
    if (!maskPath) return
    invoke('get_image_base64', { path: maskPath })
      .then(b64 => setMaskB64(`data:image/png;base64,${b64}`))
      .catch(console.error)
  }, [maskPath])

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

          <div className="tab-content">
            {tab === 'input' && (
              <ThumbGrid
                images={inputImages}
                selected={selectedIdx}
                onSelect={i => { setSelectedIdx(i); setTab('preview') }}
                emptyMsg="Selecione a pasta de entrada para visualizar os PNGs"
              />
            )}

            {tab === 'template' && (
              <div className="center-panel">
                {maskB64
                  ? <Checker className="preview-checker"><img src={maskB64} alt="Molde" /></Checker>
                  : <div className="empty-state">Selecione o PNG molde</div>
                }
              </div>
            )}

            {tab === 'preview' && (
              <div className="preview-panel">
                <div className="before-after">
                  <div className="ba-item">
                    <span className="ba-label">Original</span>
                    <Checker className="preview-checker">
                      {inputImages[selectedIdx]
                        ? <img src={inputImages[selectedIdx].thumbnail} alt="original" />
                        : <div className="empty-state">—</div>
                      }
                    </Checker>
                  </div>
                  <div className="ba-arrow">→</div>
                  <div className="ba-item">
                    <span className="ba-label">Com máscara</span>
                    <Checker className="preview-checker">
                      {previewLoading && <div className="spin-wrap"><div className="spinner" /></div>}
                      {!previewLoading && previewB64 && <img src={previewB64} alt="masked" />}
                      {!previewLoading && !previewB64 && <div className="empty-state">Selecione entrada e molde</div>}
                    </Checker>
                  </div>
                </div>

                {inputImages.length > 0 && (
                  <div className="strip">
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
            )}

            {tab === 'draw' && (
              <MaskEditor
                onMaskSaved={(path) => {
                  setMaskPath(path)
                  invoke('get_image_base64', { path })
                    .then(b64 => setMaskB64(`data:image/png;base64,${b64}`))
                    .catch(console.error)
                  setTab('template')
                }}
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
        </main>
      </div>
    </div>
  )
}
