import { useEffect, useRef, useState, useCallback } from 'react'

// Screen-pixel sizes (constant regardless of zoom)
const PX_STROKE = 2.5
const PX_ANCHOR = 5
const PX_HANDLE = 4
const PX_CLOSE  = 12
const PX_HIT    = 9
const REGION_COLOR = '#f0a030'

const dist  = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)
const clone = segs  => segs.map(s => ({ ...s }))
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

function tracePath(ctx, segs, close) {
  if (!segs.length) return
  ctx.beginPath()
  ctx.moveTo(segs[0].x, segs[0].y)
  for (let i = 1; i < segs.length; i++) {
    const p = segs[i - 1], c = segs[i]
    ctx.bezierCurveTo(p.hoX ?? p.x, p.hoY ?? p.y, c.hiX ?? c.x, c.hiY ?? c.y, c.x, c.y)
  }
  if (close && segs.length > 1) {
    const p = segs[segs.length - 1], c = segs[0]
    ctx.bezierCurveTo(p.hoX ?? p.x, p.hoY ?? p.y, c.hiX ?? c.x, c.hiY ?? c.y, c.x, c.y)
    ctx.closePath()
  }
}

/**
 * Region editor over an existing molde PNG.
 *  - No region drawn  → onRegionChange(null) → app uses the whole molde.
 *  - Region drawn      → onRegionChange(<composite base64>): white (preserve) outside
 *    the region, molde pixels inside it. So only that area of the molde cuts.
 */
export function MoldeMasker({ moldeB64, onRegionChange }) {
  const canvasRef   = useRef(null)
  const rafRef      = useRef(null)
  const moldeImgRef = useRef(null)

  const [dims,     setDims]     = useState({ w: 0, h: 0 })
  const [zoomPct,  setZoomPct]  = useState(100)
  const [segCount, setSegCount] = useState(0)
  const [closed,   setClosed]   = useState(false)

  const viewRef  = useRef({ scale: 1, ox: 0, oy: 0 })
  const panRef   = useRef({ active: false, sx: 0, sy: 0, ox0: 0, oy0: 0 })
  const spaceRef = useRef(false)

  const S = useRef({
    segs: [], closed: false,
    history: [],
    placing: false, hovered: null, moving: null, movingAll: null,
    cursor: { x: 0, y: 0 }, alt: false,
  })

  // ── Fit / sizing ─────────────────────────────────────────
  const fitView = useCallback(() => {
    const c = canvasRef.current
    if (!c || !c.width || !c.height || !dims.w || !dims.h) return
    const scale = Math.min(c.width / dims.w, c.height / dims.h) * 0.92
    viewRef.current = { scale, ox: (c.width - dims.w * scale) / 2, oy: (c.height - dims.h * scale) / 2 }
    setZoomPct(Math.round(scale * 100))
  }, [dims])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ro = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect
      canvas.width  = Math.max(1, Math.round(width))
      canvas.height = Math.max(1, Math.round(height))
    })
    ro.observe(canvas)
    return () => ro.disconnect()
  }, [])

  useEffect(() => { fitView() }, [fitView])

  // ── Load molde image; reset region for each new molde ────
  useEffect(() => {
    if (!moldeB64) {
      moldeImgRef.current = null
      S.current.segs = []; S.current.closed = false; S.current.history = []
      setClosed(false); setSegCount(0); setDims({ w: 0, h: 0 })
      if (onRegionChange) onRegionChange(null)
      return
    }
    const img = new Image()
    img.onload = () => {
      moldeImgRef.current = img
      S.current.segs = []; S.current.closed = false; S.current.history = []
      S.current.placing = false; S.current.moving = null; S.current.movingAll = null
      setClosed(false); setSegCount(0)
      setDims({ w: img.naturalWidth, h: img.naturalHeight })
      if (onRegionChange) onRegionChange(null)
    }
    img.src = moldeB64.startsWith('data:') ? moldeB64 : `data:image/png;base64,${moldeB64}`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moldeB64])

  // ── Composite (molde restricted to region) + emit ────────
  const generateComposite = useCallback(() => {
    const img = moldeImgRef.current
    const { segs, closed: cl } = S.current
    if (!img || !cl || segs.length < 3 || !dims.w) return null
    const W = dims.w, H = dims.h
    const off = document.createElement('canvas'); off.width = W; off.height = H
    const ctx = off.getContext('2d')
    // The region is a window onto the molde: only the part of the molde inside
    // the region participates in the cut. Outside the region stays transparent
    // (= cut), so the region acts purely as a selector of the molde — its own
    // border never becomes a cut edge as long as it encloses the molde shape.
    ctx.save()
    tracePath(ctx, segs, true); ctx.clip()
    ctx.drawImage(img, 0, 0, W, H)
    ctx.restore()
    return off.toDataURL('image/png').split(',')[1]
  }, [dims])

  const emit = useCallback(() => {
    if (onRegionChange) onRegionChange(generateComposite())
  }, [onRegionChange, generateComposite])

  // ── Coordinate mapping & hit radii ───────────────────────
  const toImage = e => {
    const c = canvasRef.current
    const rect = c.getBoundingClientRect()
    const { scale, ox, oy } = viewRef.current
    return { x: (e.clientX - rect.left - ox) / scale, y: (e.clientY - rect.top - oy) / scale }
  }
  const rad = () => {
    const sc = viewRef.current.scale
    return { anchor: PX_ANCHOR / sc, handle: PX_HANDLE / sc, close: PX_CLOSE / sc, hit: PX_HIT / sc }
  }

  const isInside = pos => {
    const { segs, closed: cl } = S.current
    if (!cl || segs.length < 3) return false
    const tmp = document.createElement('canvas')
    tmp.width = Math.max(1, dims.w); tmp.height = Math.max(1, dims.h)
    const ctx = tmp.getContext('2d')
    tracePath(ctx, segs, true)
    return ctx.isPointInPath(pos.x, pos.y)
  }

  const hitTest = pos => {
    const { segs } = S.current
    const rv = rad()
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i]
      if (dist(pos, s) < rv.hit)                                             return { idx: i, part: 'anchor' }
      if (s.hoX !== undefined && dist(pos, { x: s.hoX, y: s.hoY }) < rv.hit) return { idx: i, part: 'ho' }
      if (s.hiX !== undefined && dist(pos, { x: s.hiX, y: s.hiY }) < rv.hit) return { idx: i, part: 'hi' }
    }
    return null
  }

  const nearFirst = pos => {
    const { segs, closed: cl } = S.current
    return !cl && segs.length >= 3 && dist(pos, segs[0]) < rad().close
  }

  // ── History ──────────────────────────────────────────────
  const pushHistory = () => {
    S.current.history.push({ segs: clone(S.current.segs), closed: S.current.closed })
    if (S.current.history.length > 60) S.current.history.shift()
  }
  const undo = useCallback(() => {
    const h = S.current.history
    if (!h.length) return
    const prev = h.pop()
    S.current.segs = prev.segs; S.current.closed = prev.closed
    S.current.moving = null; S.current.movingAll = null
    setClosed(S.current.closed); setSegCount(S.current.segs.length)
    if (onRegionChange) onRegionChange(generateComposite())
  }, [onRegionChange, generateComposite])

  const convertPoint = idx => {
    pushHistory()
    const segs = S.current.segs, seg = segs[idx]
    if (seg.smooth) {
      seg.smooth = false
    } else {
      const n = segs.length
      const prev = segs[(idx - 1 + n) % n], next = segs[(idx + 1) % n]
      const dx = next.x - prev.x, dy = next.y - prev.y
      const arm = dist(prev, next) * 0.25, len = Math.hypot(dx, dy) || 1
      seg.hoX = seg.x + (dx/len)*arm; seg.hoY = seg.y + (dy/len)*arm
      seg.hiX = seg.x - (dx/len)*arm; seg.hiY = seg.y - (dy/len)*arm
      seg.smooth = true
    }
  }

  // ── Render ───────────────────────────────────────────────
  const draw = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas || !canvas.width || !canvas.height) return
    const ctx = canvas.getContext('2d')
    const { segs, closed: cl, cursor, hovered, moving, placing } = S.current
    const { scale, ox, oy } = viewRef.current
    const W = dims.w, H = dims.h
    const rv = rad()

    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.save()
    ctx.imageSmoothingEnabled = scale < 1.5
    ctx.setTransform(scale, 0, 0, scale, ox, oy)

    // molde background
    if (moldeImgRef.current && W && H) ctx.drawImage(moldeImgRef.current, 0, 0, W, H)

    // darken the preserved (outside-region) area so the active zone stands out
    if (cl && segs.length > 2) {
      ctx.save()
      ctx.beginPath()
      ctx.rect(0, 0, W, H)
      tracePath(ctx, segs, true)
      ctx.fillStyle = 'rgba(0,0,0,0.40)'
      ctx.fill('evenodd')
      ctx.restore()
    }

    // region fill + stroke
    if (segs.length) {
      if (cl) {
        tracePath(ctx, segs, true)
        ctx.fillStyle = 'rgba(240,160,48,0.12)'
        ctx.fill()
      }
      ctx.save()
      ctx.strokeStyle = REGION_COLOR
      ctx.lineWidth = PX_STROKE / scale
      if (!cl) ctx.setLineDash([6 / scale, 4 / scale])
      tracePath(ctx, segs, cl); ctx.stroke(); ctx.setLineDash([])
      ctx.restore()
    }

    // preview segment to cursor while drawing
    if (!cl && segs.length > 0) {
      const last = segs[segs.length - 1]
      const target = nearFirst(cursor) ? segs[0] : cursor
      ctx.save()
      ctx.strokeStyle = REGION_COLOR; ctx.globalAlpha = 0.5
      ctx.lineWidth = PX_STROKE / scale; ctx.setLineDash([5 / scale, 3 / scale])
      ctx.beginPath(); ctx.moveTo(last.x, last.y)
      ctx.bezierCurveTo(last.hoX ?? last.x, last.hoY ?? last.y, target.hiX ?? target.x, target.hiY ?? target.y, target.x, target.y)
      ctx.stroke(); ctx.setLineDash([]); ctx.restore()
    }

    // handles
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]
      const show = cl || hovered?.idx === i || moving?.idx === i || (i === segs.length - 1 && placing)
      if (!show) continue
      const drawH = (hx, hy, part) => {
        if (hx === undefined) return
        const hot = (hovered?.idx === i && hovered?.part === part) || (moving?.idx === i && moving?.part === part)
        ctx.save()
        ctx.strokeStyle = 'rgba(255,255,255,0.3)'; ctx.lineWidth = 1 / scale
        ctx.beginPath(); ctx.moveTo(seg.x, seg.y); ctx.lineTo(hx, hy); ctx.stroke()
        ctx.beginPath(); ctx.arc(hx, hy, hot ? rv.handle * 1.5 : rv.handle, 0, Math.PI * 2)
        ctx.fillStyle = hot ? '#ffd966' : 'rgba(255,255,255,0.85)'; ctx.fill()
        ctx.restore()
      }
      drawH(seg.hoX, seg.hoY, 'ho'); drawH(seg.hiX, seg.hiY, 'hi')
    }

    // anchors
    for (let i = 0; i < segs.length; i++) {
      const seg  = segs[i]
      const snap = i === 0 && nearFirst(cursor)
      const isHot = hovered?.idx === i && hovered?.part === 'anchor'
      const isSm = !!seg.smooth
      const rv2  = snap ? rv.close : (isHot ? rv.anchor * 1.4 : rv.anchor)
      ctx.save(); ctx.translate(seg.x, seg.y)
      if (!isSm) ctx.rotate(Math.PI / 4)
      ctx.beginPath()
      if (isSm) ctx.arc(0, 0, rv2, 0, Math.PI * 2)
      else { const s = rv2 * 0.85; ctx.rect(-s, -s, s * 2, s * 2) }
      if (snap)                          { ctx.fillStyle = 'rgba(255,85,85,0.3)'; ctx.strokeStyle = '#ff5555';     ctx.lineWidth = 2 / scale }
      else if (i === 0)                  { ctx.fillStyle = '#fff';                ctx.strokeStyle = REGION_COLOR;  ctx.lineWidth = 1.5 / scale }
      else if (isHot && S.current.alt && cl) { ctx.fillStyle = '#ffd966';        ctx.strokeStyle = '#fff';        ctx.lineWidth = 1.5 / scale }
      else if (isHot)                    { ctx.fillStyle = REGION_COLOR;          ctx.strokeStyle = '#fff';        ctx.lineWidth = 1.5 / scale }
      else                               { ctx.fillStyle = REGION_COLOR;          ctx.strokeStyle = '#fff';        ctx.lineWidth = 1 / scale }
      ctx.fill(); ctx.stroke(); ctx.restore()
    }

    ctx.restore()
  }, [dims])

  useEffect(() => {
    const loop = () => { draw(); rafRef.current = requestAnimationFrame(loop) }
    rafRef.current = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(rafRef.current)
  }, [draw])

  // ── Wheel zoom (non-passive) ─────────────────────────────
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onWheel = e => {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15
      const { scale, ox, oy } = viewRef.current
      const rect = canvas.getBoundingClientRect()
      const cx = e.clientX - rect.left, cy = e.clientY - rect.top
      const ix = (cx - ox) / scale, iy = (cy - oy) / scale
      const ns = clamp(scale * factor, 0.02, 40)
      viewRef.current = { scale: ns, ox: cx - ix * ns, oy: cy - iy * ns }
      setZoomPct(Math.round(ns * 100))
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [])

  // ── Mouse ────────────────────────────────────────────────
  const onMouseDown = e => {
    if (e.button === 1 || (e.button === 0 && spaceRef.current)) {
      e.preventDefault()
      panRef.current = { active: true, sx: e.clientX, sy: e.clientY, ox0: viewRef.current.ox, oy0: viewRef.current.oy }
      return
    }
    if (e.button !== 0 || !moldeImgRef.current) return

    const pos = toImage(e)
    const st = S.current

    if (st.closed) {
      const h = hitTest(pos)
      if (!h) {
        if (isInside(pos)) {
          pushHistory()
          st.movingAll = { startX: pos.x, startY: pos.y, origSegs: clone(st.segs), axisLock: null }
        }
        return
      }
      if (e.altKey && h.part === 'anchor') { convertPoint(h.idx); emit(); return }
      pushHistory(); st.moving = h; return
    }

    if (nearFirst(pos)) { pushHistory(); st.closed = true; setClosed(true); emit(); return }

    if (e.altKey) { const h = hitTest(pos); if (h?.part === 'anchor') { convertPoint(h.idx); return } }

    pushHistory()
    st.placing = true
    st.segs.push({ x: pos.x, y: pos.y, smooth: false })
    setSegCount(st.segs.length)
  }

  const onMouseMove = e => {
    if (panRef.current.active) {
      viewRef.current.ox = panRef.current.ox0 + (e.clientX - panRef.current.sx)
      viewRef.current.oy = panRef.current.oy0 + (e.clientY - panRef.current.sy)
      return
    }

    const pos = toImage(e)
    const st = S.current
    st.cursor = pos; st.alt = e.altKey
    const { placing, moving } = st

    if (placing && st.segs.length > 0) {
      const last = st.segs[st.segs.length - 1]
      const dx = pos.x - last.x, dy = pos.y - last.y
      last.hoX = pos.x; last.hoY = pos.y; last.hiX = last.x - dx; last.hiY = last.y - dy; last.smooth = true
      return
    }

    if (st.movingAll) {
      const mv = st.movingAll
      if (!e.shiftKey && mv.axisLock) { mv.origSegs = clone(st.segs); mv.startX = pos.x; mv.startY = pos.y; mv.axisLock = null }
      let dx = pos.x - mv.startX, dy = pos.y - mv.startY
      if (e.shiftKey) {
        if (!mv.axisLock) {
          const th = 5 / viewRef.current.scale
          if (Math.abs(dx) > th || Math.abs(dy) > th) mv.axisLock = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y'
        }
        if (mv.axisLock === 'x') dy = 0
        else if (mv.axisLock === 'y') dx = 0
      }
      st.segs.forEach((seg, i) => {
        const o = mv.origSegs[i]
        seg.x = o.x + dx; seg.y = o.y + dy
        if (o.hoX !== undefined) { seg.hoX = o.hoX + dx; seg.hoY = o.hoY + dy }
        if (o.hiX !== undefined) { seg.hiX = o.hiX + dx; seg.hiY = o.hiY + dy }
      })
      canvasRef.current.style.cursor = 'grabbing'; return
    }

    if (st.closed && moving) {
      const seg = st.segs[moving.idx]
      if (moving.part === 'anchor') {
        const dx = pos.x - seg.x, dy = pos.y - seg.y
        if (seg.hoX !== undefined) { seg.hoX += dx; seg.hoY += dy }
        if (seg.hiX !== undefined) { seg.hiX += dx; seg.hiY += dy }
        seg.x = pos.x; seg.y = pos.y
      } else if (moving.part === 'ho') {
        seg.hoX = pos.x; seg.hoY = pos.y
        if (seg.smooth && !e.altKey) { seg.hiX = 2*seg.x - pos.x; seg.hiY = 2*seg.y - pos.y }
      } else {
        seg.hiX = pos.x; seg.hiY = pos.y
        if (seg.smooth && !e.altKey) { seg.hoX = 2*seg.x - pos.x; seg.hoY = 2*seg.y - pos.y }
      }
      return
    }

    st.hovered = hitTest(pos)
    const cv = canvasRef.current
    if (spaceRef.current) cv.style.cursor = 'grab'
    else if (st.closed && !st.hovered && isInside(pos)) cv.style.cursor = 'move'
    else cv.style.cursor = 'crosshair'
  }

  const onMouseUp = () => {
    const wasEditing = !!(S.current.moving || S.current.movingAll)
    panRef.current.active = false; S.current.placing = false
    S.current.moving = null; S.current.movingAll = null
    const cv = canvasRef.current
    if (cv) cv.style.cursor = spaceRef.current ? 'grab' : 'crosshair'
    if (wasEditing && S.current.closed) emit()
  }

  // ── Keyboard ─────────────────────────────────────────────
  useEffect(() => {
    const dn = e => {
      S.current.alt = e.altKey
      if (e.key === ' ') { spaceRef.current = true; e.preventDefault(); return }
      if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); undo(); return }
      if (e.key === 'Escape') { resetRegion(); return }
      if (e.key === 'Enter' && !S.current.closed && S.current.segs.length >= 3) {
        pushHistory(); S.current.closed = true; setClosed(true); emit(); return
      }
      if (e.key === 'Backspace' && !S.current.closed && !S.current.placing) {
        if (!S.current.segs.length) return
        pushHistory(); S.current.segs.pop(); setSegCount(S.current.segs.length)
      }
    }
    const up = e => { S.current.alt = e.altKey; if (e.key === ' ') spaceRef.current = false }
    window.addEventListener('keydown', dn); window.addEventListener('keyup', up)
    return () => { window.removeEventListener('keydown', dn); window.removeEventListener('keyup', up) }
  }, [undo, emit])

  // ── Reset / zoom ─────────────────────────────────────────
  const resetRegion = () => {
    pushHistory()
    S.current.segs = []; S.current.closed = false
    S.current.placing = false; S.current.moving = null; S.current.movingAll = null
    setClosed(false); setSegCount(0)
    if (onRegionChange) onRegionChange(null)
  }

  const zoomAt = factor => {
    const { scale, ox, oy } = viewRef.current
    const c = canvasRef.current
    const cx = c.width / 2, cy = c.height / 2
    const ix = (cx - ox) / scale, iy = (cy - oy) / scale
    const ns = clamp(scale * factor, 0.02, 40)
    viewRef.current = { scale: ns, ox: cx - ix * ns, oy: cy - iy * ns }
    setZoomPct(Math.round(ns * 100))
  }

  const hasRegion = closed && segCount > 2

  return (
    <div className="mask-editor">
      <div className="mask-controls">
        <div className="mask-hint-row" style={{ borderTop: 'none', paddingTop: 0, marginTop: 0 }}>
          <span className="mask-hint">
            {hasRegion
              ? '✓ Região ativa — só esta área do molde recorta · arrastar dentro=mover · Alt+clique=converter ponto · Ctrl+Z'
              : segCount === 0
                ? 'Sem região = o molde inteiro recorta. Desenhe p/ limitar: Clique=ponto · Clique+arrastar=curva · Enter=fechar'
                : `${segCount} ponto(s) · clique no ⊙ inicial p/ fechar · Backspace=apaga · Esc=resetar`}
          </span>
          <div className="mask-btns">
            <button className="btn-reset-mask" onClick={resetRegion}>Resetar região</button>
          </div>
        </div>
      </div>

      <div className="mask-canvas-wrap checker">
        <canvas
          ref={canvasRef}
          className="mask-canvas"
          style={{ display: 'block', width: '100%', height: '100%' }}
          onMouseDown={onMouseDown}
          onMouseMove={onMouseMove}
          onMouseUp={onMouseUp}
          onMouseLeave={onMouseUp}
        />
        {!moldeImgRef.current && (
          <div className="mask-empty-overlay">Carregando molde…</div>
        )}
      </div>

      <div className="zoom-bar-bottom">
        <button className="zoom-btn" onClick={() => zoomAt(1 / 1.25)}>−</button>
        <span className="zoom-pct">{zoomPct}%</span>
        <button className="zoom-btn" onClick={() => zoomAt(1.25)}>+</button>
        <button className="zoom-btn zoom-fit" onClick={fitView} title="Encaixar na tela">⊡</button>
      </div>

      <div className="mask-legend">
        <span><span style={{ color: REGION_COLOR }}>●</span> região de corte</span>
        <span>Scroll=zoom · Espaço+drag=pan · Enter=fechar · Esc=resetar</span>
      </div>
    </div>
  )
}
