import { useEffect, useRef, useState, useCallback } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

// Screen-pixel sizes (constant regardless of zoom)
const PX_STROKE_PATH   = 2.5
const PX_STROKE_REGION = 2.5
const PX_ANCHOR        = 5
const PX_HANDLE        = 4
const PX_CLOSE         = 12
const PX_HIT           = 9

const MASK_COLOR   = '#8b7fff'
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

export function MaskEditor({ onMaskSaved, inputFolder = '', outputFolder = '', invert = false, onProcessComplete, onMaskChange }) {
  const canvasRef  = useRef(null)
  const wrapRef    = useRef(null)
  const rafRef     = useRef(null)

  const [dims, setDims] = useState({ w: 800, h: 600 })
  const targetImgRef   = useRef(null)
  const templateImgRef = useRef(null)
  const [targetLabel,   setTargetLabel]   = useState('')
  const [templateLabel, setTemplateLabel] = useState('')

  // view: scale = canvas-pixels per image-pixel
  const viewRef = useRef({ scale: 1, ox: 0, oy: 0 })
  const panRef  = useRef({ active: false, sx: 0, sy: 0, ox0: 0, oy0: 0 })
  const spaceRef = useRef(false)
  const [zoomPct, setZoomPct] = useState(100)

  // Drawing state — two independent paths
  const S = useRef({
    mask:   { segs: [], closed: false },
    region: { segs: [], closed: false },
    mode:   'mask',  // 'mask' | 'region'
    history: [],
    placing: false, hovered: null, moving: null, movingAll: null,
    cursor: { x: 0, y: 0 }, alt: false,
    targetOp: 0.85, templateOp: 0.50,
  })

  const [drawMode,     setDrawMode]     = useState('mask')
  const [closed,       setClosed]       = useState(false)
  const [segCount,     setSegCount]     = useState(0)
  const [selectionFile,  setSelectionFile]  = useState('')
  const [autoProcessing, setAutoProcessing] = useState(false)
  const [autoProgress,   setAutoProgress]   = useState({ current: 0, total: 0, filename: '' })
  const [autoResult,     setAutoResult]     = useState(null)
  const [targetOp,     setTargetOp]     = useState(0.85)
  const [templateOp,   setTemplateOp]   = useState(0.50)
  const [showTarget,   setShowTarget]   = useState(true)
  const [showTemplate, setShowTemplate] = useState(true)

  useEffect(() => { S.current.targetOp   = showTarget   ? targetOp   : 0 }, [targetOp,   showTarget])
  useEffect(() => { S.current.templateOp = showTemplate ? templateOp : 0 }, [templateOp, showTemplate])

  // Active path helpers
  const active = () => S.current[S.current.mode]

  // ── Canvas fills its container via ResizeObserver ────────
  const fitView = useCallback(() => {
    const c = canvasRef.current
    if (!c || !c.width || !c.height) return
    const W = c.width, H = c.height
    const iW = dims.w, iH = dims.h
    const scale = Math.min(W / iW, H / iH) * 0.92
    const ox = (W - iW * scale) / 2
    const oy = (H - iH * scale) / 2
    viewRef.current = { scale, ox, oy }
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

  // Re-fit whenever dims change (new image loaded)
  useEffect(() => { fitView() }, [fitView])

  // ── Image loading ────────────────────────────────────────
  const loadImg = (b64, ref) => {
    const img = new Image()
    img.onload = () => { ref.current = img }
    img.src = `data:image/png;base64,${b64}`
  }

  const pickTarget = async () => {
    const path = await invoke('pick_file')
    if (!path) return
    const info = await invoke('get_image_info', { path })
    setDims({ w: info.width, h: info.height })
    const b64 = await invoke('get_image_thumbnail', { path, maxSize: Math.max(info.width, info.height) })
    loadImg(b64, targetImgRef)
    setTargetLabel(path.split(/[\\/]/).pop())
  }

  const pickTemplate = async () => {
    const path = await invoke('pick_file')
    if (!path) return
    const b64 = await invoke('get_image_base64_full', { path })
    loadImg(b64, templateImgRef)
    setTemplateLabel(path.split(/[\\/]/).pop())
  }

  // ── Coordinate mapping ───────────────────────────────────
  const toImage = e => {
    const c = canvasRef.current
    const r = c.getBoundingClientRect()
    const { scale, ox, oy } = viewRef.current
    return {
      x: (e.clientX - r.left - ox) / scale,
      y: (e.clientY - r.top  - oy) / scale,
    }
  }

  // Radii in image-space so they render at constant screen size
  const r = () => {
    const sc = viewRef.current.scale
    return {
      anchor: PX_ANCHOR / sc,
      handle: PX_HANDLE / sc,
      close:  PX_CLOSE  / sc,
      hit:    PX_HIT    / sc,
    }
  }

  // ── Point-in-path test (image-space) ────────────────────
  const isInsideActivePath = pos => {
    const act = active()
    if (!act.closed || act.segs.length < 3) return false
    const tmp = document.createElement('canvas')
    tmp.width = Math.max(1, dims.w); tmp.height = Math.max(1, dims.h)
    const ctx = tmp.getContext('2d')
    tracePath(ctx, act.segs, true)
    return ctx.isPointInPath(pos.x, pos.y)
  }

  // ── Hit testing (active path only) ───────────────────────
  const hitTest = pos => {
    const segs = active().segs
    const rv   = r()
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i]
      if (dist(pos, s) < rv.hit)                                             return { idx: i, part: 'anchor' }
      if (s.hoX !== undefined && dist(pos, { x: s.hoX, y: s.hoY }) < rv.hit) return { idx: i, part: 'ho' }
      if (s.hiX !== undefined && dist(pos, { x: s.hiX, y: s.hiY }) < rv.hit) return { idx: i, part: 'hi' }
    }
    return null
  }

  const nearFirst = pos => {
    const { segs, closed: cl } = active()
    return !cl && segs.length >= 3 && dist(pos, segs[0]) < r().close
  }

  // ── History ──────────────────────────────────────────────
  const pushHistory = () => {
    S.current.history.push({
      mask:   { segs: clone(S.current.mask.segs),   closed: S.current.mask.closed },
      region: { segs: clone(S.current.region.segs), closed: S.current.region.closed },
    })
    if (S.current.history.length > 60) S.current.history.shift()
  }

  const undo = useCallback(() => {
    const h = S.current.history
    if (!h.length) return
    const prev = h.pop()
    S.current.mask   = prev.mask
    S.current.region = prev.region
    S.current.moving = null
    const a = active()
    setClosed(a.closed); setSegCount(a.segs.length)
  }, [])

  // ── Convert point ────────────────────────────────────────
  const convertPoint = idx => {
    pushHistory()
    const segs = active().segs, seg = segs[idx]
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
  const drawPath = useCallback((ctx, segs, closed_, activeMode, mode, rv) => {
    if (!segs.length) return
    const isActive = activeMode === mode
    const color    = mode === 'mask' ? MASK_COLOR : REGION_COLOR
    const alpha    = isActive ? 1 : 0.35

    // fill
    if (closed_) {
      tracePath(ctx, segs, true)
      ctx.fillStyle = mode === 'mask'
        ? `rgba(108,99,255,${isActive ? 0.18 : 0.07})`
        : `rgba(240,160,48,${isActive ? 0.15 : 0.05})`
      ctx.fill()
    }

    // stroke
    ctx.save()
    ctx.globalAlpha = alpha
    ctx.strokeStyle = color
    ctx.lineWidth   = (isActive ? PX_STROKE_PATH : 1.5) / viewRef.current.scale
    if (!closed_) ctx.setLineDash([6 / viewRef.current.scale, 4 / viewRef.current.scale])
    tracePath(ctx, segs, closed_); ctx.stroke(); ctx.setLineDash([])
    ctx.restore()
  }, [])

  const draw = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas || !canvas.width || !canvas.height) return
    const ctx = canvas.getContext('2d')
    const { mask, region, mode, cursor, hovered, moving, placing,
            targetOp: tOp, templateOp: mOp } = S.current
    const { scale, ox, oy } = viewRef.current
    const W = canvas.width, H = canvas.height
    const rv = r()

    ctx.clearRect(0, 0, W, H)
    ctx.save()
    ctx.imageSmoothingEnabled = scale < 1.5
    ctx.setTransform(scale, 0, 0, scale, ox, oy)
    const iW = dims.w, iH = dims.h

    // background images
    if (targetImgRef.current && tOp > 0) {
      ctx.save(); ctx.globalAlpha = tOp
      ctx.drawImage(targetImgRef.current, 0, 0, iW, iH); ctx.restore()
    }
    if (templateImgRef.current && mOp > 0) {
      ctx.save(); ctx.globalAlpha = mOp
      ctx.drawImage(templateImgRef.current, 0, 0, iW, iH); ctx.restore()
    }

    // draw inactive path first (behind), then active
    const inactive = mode === 'mask' ? 'region' : 'mask'
    drawPath(ctx, S.current[inactive].segs, S.current[inactive].closed, mode, inactive, rv)
    drawPath(ctx, S.current[mode].segs,     S.current[mode].closed,     mode, mode,     rv)

    // preview segment
    const act = S.current[mode]
    if (!act.closed && act.segs.length > 0) {
      const last   = act.segs[act.segs.length - 1]
      const target = nearFirst(cursor) ? act.segs[0] : cursor
      ctx.save()
      ctx.strokeStyle = mode === 'mask' ? MASK_COLOR : REGION_COLOR
      ctx.globalAlpha = 0.5
      ctx.lineWidth   = PX_STROKE_PATH / scale
      ctx.setLineDash([5/scale, 3/scale])
      ctx.beginPath(); ctx.moveTo(last.x, last.y)
      ctx.bezierCurveTo(last.hoX??last.x,last.hoY??last.y,target.hiX??target.x,target.hiY??target.y,target.x,target.y)
      ctx.stroke(); ctx.setLineDash([]); ctx.restore()
    }

    // handles (active path, on hover or edit mode)
    const segs    = act.segs
    const color   = mode === 'mask' ? MASK_COLOR : REGION_COLOR
    for (let i = 0; i < segs.length; i++) {
      const seg  = segs[i]
      const show = act.closed || hovered?.idx === i || moving?.idx === i || (i === segs.length - 1 && placing)
      if (!show) continue
      const drawH = (hx, hy, part) => {
        if (hx === undefined) return
        const hot = (hovered?.idx===i&&hovered?.part===part)||(moving?.idx===i&&moving?.part===part)
        ctx.save()
        ctx.strokeStyle='rgba(255,255,255,0.25)'; ctx.lineWidth=1/scale
        ctx.beginPath(); ctx.moveTo(seg.x,seg.y); ctx.lineTo(hx,hy); ctx.stroke()
        ctx.beginPath(); ctx.arc(hx,hy,hot?rv.handle*1.5:rv.handle,0,Math.PI*2)
        ctx.fillStyle=hot?'#ffd966':'rgba(255,255,255,0.8)'; ctx.fill()
        ctx.restore()
      }
      drawH(seg.hoX,seg.hoY,'ho'); drawH(seg.hiX,seg.hiY,'hi')
    }

    // anchor points
    for (let i = 0; i < segs.length; i++) {
      const seg   = segs[i]
      const snap  = i===0 && nearFirst(cursor)
      const isHot = hovered?.idx===i && hovered?.part==='anchor'
      const isSm  = !!seg.smooth
      const rv2   = snap ? rv.close : (isHot ? rv.anchor*1.4 : rv.anchor)

      ctx.save()
      ctx.translate(seg.x, seg.y)
      if (!isSm) ctx.rotate(Math.PI/4)
      ctx.beginPath()
      if (isSm) ctx.arc(0,0,rv2,0,Math.PI*2)
      else { const s=rv2*0.85; ctx.rect(-s,-s,s*2,s*2) }
      if (snap)                 { ctx.fillStyle='rgba(255,85,85,0.3)';  ctx.strokeStyle='#ff5555'; ctx.lineWidth=2/scale }
      else if (i===0)           { ctx.fillStyle='#fff';                  ctx.strokeStyle=color;     ctx.lineWidth=1.5/scale }
      else if (isHot&&S.current.alt&&act.closed){ ctx.fillStyle='#ffd966'; ctx.strokeStyle='#fff'; ctx.lineWidth=1.5/scale }
      else if (isHot)           { ctx.fillStyle=color;                   ctx.strokeStyle='#fff';    ctx.lineWidth=1.5/scale }
      else                      { ctx.fillStyle=color;                   ctx.strokeStyle='#fff';    ctx.lineWidth=1/scale }
      ctx.fill(); ctx.stroke()
      ctx.restore()
    }

    // drag handle preview while placing
    if (placing && segs.length > 0) {
      const last = segs[segs.length-1]
      if (last.hoX !== undefined) {
        ctx.save()
        ctx.strokeStyle='rgba(255,255,255,0.4)'; ctx.lineWidth=1/scale; ctx.setLineDash([3/scale,2/scale])
        ctx.beginPath(); ctx.moveTo(last.hiX??last.x,last.hiY??last.y); ctx.lineTo(last.hoX,last.hoY)
        ctx.stroke(); ctx.setLineDash([]); ctx.restore()
      }
    }

    ctx.restore() // restore view transform
  }, [dims, drawPath])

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
      const factor = e.deltaY < 0 ? 1.15 : 1/1.15
      const { scale, ox, oy } = viewRef.current
      const r  = canvas.getBoundingClientRect()
      const cx = e.clientX - r.left, cy = e.clientY - r.top
      const ix = (cx - ox) / scale,  iy = (cy - oy) / scale
      const ns = clamp(scale * factor, 0.02, 40)
      viewRef.current = { scale: ns, ox: cx - ix*ns, oy: cy - iy*ns }
      setZoomPct(Math.round(ns * 100))
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [])

  // ── Generate mask as base64 (shared by export + auto-process) ──
  const generateMaskB64 = useCallback(() => {
    const W = dims.w, H = dims.h
    const off = document.createElement('canvas'); off.width = W; off.height = H
    const ctx = off.getContext('2d')
    const { mask, region } = S.current

    if (region.segs.length > 2 && region.closed) {
      // Outside region → preserved (white). Inside region → only mask shape kept.
      // If no mask drawn, the region itself becomes the shape.
      ctx.fillStyle = 'white'; ctx.fillRect(0, 0, W, H)
      // Punch the region transparent with destination-out (WebView2 ignores
      // the clip on clearRect, which would wipe the whole canvas).
      ctx.save()
      ctx.globalCompositeOperation = 'destination-out'
      tracePath(ctx, region.segs, true); ctx.fill()
      ctx.restore()
      // Fill the kept shape (clipped to the region).
      ctx.save()
      tracePath(ctx, region.segs, true); ctx.clip()
      const shapeSegs = (mask.segs.length > 2 && mask.closed) ? mask.segs : region.segs
      tracePath(ctx, shapeSegs, true)
      ctx.fillStyle = 'white'; ctx.fill()
      ctx.restore()
    } else {
      tracePath(ctx, mask.segs, true)
      ctx.fillStyle = 'white'; ctx.fill()
    }
    return off.toDataURL('image/png').split(',')[1]
  }, [dims])

  // ── Emit the current mask to the app (live molde) ──
  const emitMaskChange = useCallback(() => {
    if (!onMaskChange) return
    const { mask, region } = S.current
    const hasShape = (mask.closed && mask.segs.length > 2) ||
                     (region.closed && region.segs.length > 2)
    onMaskChange(hasShape ? generateMaskB64() : null)
  }, [onMaskChange, generateMaskB64])

  // ── Auto-process: runs when a path is closed if folders are ready ──
  const triggerAutoProcess = useCallback(async () => {
    if (!inputFolder || !outputFolder) return
    const { mask, region } = S.current
    const hasShape = (mask.closed && mask.segs.length > 2) ||
                     (region.closed && region.segs.length > 2)
    if (!hasShape) return

    const b64 = generateMaskB64()
    setAutoProcessing(true)
    setAutoResult(null)
    setAutoProgress({ current: 0, total: 0, filename: '' })

    const unlisten = await listen('progress', e => setAutoProgress(e.payload))
    try {
      const result = await invoke('process_all_from_mask_b64', {
        inputFolder,
        maskB64: b64,
        outputFolder,
        invert,
      })
      setAutoResult(result)
      if (onProcessComplete) onProcessComplete(result)
    } catch (err) {
      console.error('Auto-process error:', err)
      setAutoResult({ processed: 0, errors: [String(err)] })
    } finally {
      unlisten()
      setAutoProcessing(false)
    }
  }, [inputFolder, outputFolder, invert, generateMaskB64, onProcessComplete])

  // ── Mouse events ─────────────────────────────────────────
  const onMouseDown = e => {
    if (e.button===1 || (e.button===0 && spaceRef.current)) {
      e.preventDefault()
      panRef.current = { active:true, sx:e.clientX, sy:e.clientY, ox0:viewRef.current.ox, oy0:viewRef.current.oy }
      return
    }
    if (e.button !== 0) return

    const pos = toImage(e)
    const act = active()

    if (act.closed) {
      const h = hitTest(pos)
      if (!h) {
        if (isInsideActivePath(pos)) {
          pushHistory()
          S.current.movingAll = { startX: pos.x, startY: pos.y, origSegs: clone(act.segs), axisLock: null }
        }
        return
      }
      if (e.altKey && h.part==='anchor') { convertPoint(h.idx); return }
      pushHistory(); S.current.moving = h; return
    }

    if (nearFirst(pos)) { pushHistory(); act.closed=true; setClosed(true); emitMaskChange(); triggerAutoProcess(); return }

    if (e.altKey) {
      const h = hitTest(pos)
      if (h?.part==='anchor') { convertPoint(h.idx); return }
    }

    pushHistory()
    S.current.placing = true
    act.segs.push({ x:pos.x, y:pos.y, smooth:false })
    setSegCount(act.segs.length)
  }

  const onMouseMove = e => {
    if (panRef.current.active) {
      viewRef.current.ox = panRef.current.ox0 + (e.clientX - panRef.current.sx)
      viewRef.current.oy = panRef.current.oy0 + (e.clientY - panRef.current.sy)
      return
    }

    const pos = toImage(e)
    S.current.cursor = pos
    S.current.alt    = e.altKey
    const { placing, moving } = S.current
    const act = active()

    if (placing && act.segs.length > 0) {
      const last = act.segs[act.segs.length-1]
      const dx = pos.x-last.x, dy = pos.y-last.y
      last.hoX=pos.x; last.hoY=pos.y; last.hiX=last.x-dx; last.hiY=last.y-dy; last.smooth=true
      return
    }

    if (S.current.movingAll) {
      const mv = S.current.movingAll

      // Shift released mid-drag: re-base so there's no position jump
      if (!e.shiftKey && mv.axisLock) {
        mv.origSegs = clone(act.segs)
        mv.startX = pos.x; mv.startY = pos.y
        mv.axisLock = null
      }

      let dx = pos.x - mv.startX, dy = pos.y - mv.startY

      if (e.shiftKey) {
        // Determine axis lock once movement exceeds 5 screen pixels
        if (!mv.axisLock) {
          const threshold = 5 / viewRef.current.scale
          if (Math.abs(dx) > threshold || Math.abs(dy) > threshold)
            mv.axisLock = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y'
        }
        if (mv.axisLock === 'x') dy = 0
        else if (mv.axisLock === 'y') dx = 0
      }

      act.segs.forEach((seg, i) => {
        const orig = mv.origSegs[i]
        seg.x = orig.x + dx; seg.y = orig.y + dy
        if (orig.hoX !== undefined) { seg.hoX = orig.hoX + dx; seg.hoY = orig.hoY + dy }
        if (orig.hiX !== undefined) { seg.hiX = orig.hiX + dx; seg.hiY = orig.hiY + dy }
      })
      canvasRef.current.style.cursor = 'grabbing'
      return
    }

    if (act.closed && moving) {
      const seg = act.segs[moving.idx]
      if (moving.part==='anchor') {
        const dx=pos.x-seg.x,dy=pos.y-seg.y
        if(seg.hoX!==undefined){seg.hoX+=dx;seg.hoY+=dy}
        if(seg.hiX!==undefined){seg.hiX+=dx;seg.hiY+=dy}
        seg.x=pos.x;seg.y=pos.y
      } else if (moving.part==='ho') {
        seg.hoX=pos.x;seg.hoY=pos.y
        if(seg.smooth&&!e.altKey){seg.hiX=2*seg.x-pos.x;seg.hiY=2*seg.y-pos.y}
      } else {
        seg.hiX=pos.x;seg.hiY=pos.y
        if(seg.smooth&&!e.altKey){seg.hoX=2*seg.x-pos.x;seg.hoY=2*seg.y-pos.y}
      }
      return
    }

    S.current.hovered = hitTest(pos)
    const cv = canvasRef.current
    if (spaceRef.current) cv.style.cursor = 'grab'
    else if (act.closed && !S.current.hovered && isInsideActivePath(pos)) cv.style.cursor = 'move'
    else cv.style.cursor = 'crosshair'
  }

  const onMouseUp = () => {
    const wasEditing = !!(S.current.moving || S.current.movingAll)
    panRef.current.active = false; S.current.placing = false
    S.current.moving = null; S.current.movingAll = null
    const cv = canvasRef.current
    if (cv) cv.style.cursor = spaceRef.current ? 'grab' : 'crosshair'
    if (wasEditing && active().closed) emitMaskChange()
  }

  // ── Keyboard ─────────────────────────────────────────────
  useEffect(() => {
    const dn = e => {
      S.current.alt = e.altKey
      if (e.key===' ') { spaceRef.current=true; e.preventDefault(); return }
      if ((e.ctrlKey||e.metaKey) && e.key==='z') { e.preventDefault(); undo(); return }
      if (e.key==='Escape') { resetActive(); return }
      if (e.key==='Enter' && !active().closed && active().segs.length>=3) {
        pushHistory(); active().closed=true; setClosed(true); emitMaskChange(); triggerAutoProcess(); return
      }
      if (e.key==='Backspace' && !active().closed && !S.current.placing) {
        if (!active().segs.length) return
        pushHistory(); active().segs.pop(); setSegCount(active().segs.length)
      }
    }
    const up = e => { S.current.alt=e.altKey; if(e.key===' ')spaceRef.current=false }
    window.addEventListener('keydown',dn); window.addEventListener('keyup',up)
    return () => { window.removeEventListener('keydown',dn); window.removeEventListener('keyup',up) }
  }, [undo, triggerAutoProcess, emitMaskChange])

  // ── Mode switch ──────────────────────────────────────────
  const switchMode = mode => {
    S.current.mode    = mode
    S.current.placing = false
    S.current.moving  = null
    S.current.hovered = null
    const a = S.current[mode]
    setDrawMode(mode)
    setClosed(a.closed)
    setSegCount(a.segs.length)
  }

  // ── Reset ────────────────────────────────────────────────
  const resetActive = () => {
    pushHistory()
    S.current[S.current.mode] = { segs:[], closed:false }
    S.current.placing=false; S.current.moving=null
    setClosed(false); setSegCount(0)
  }

  const resetAll = () => {
    S.current.mask={ segs:[], closed:false }; S.current.region={ segs:[], closed:false }
    S.current.placing=false; S.current.moving=null
    setClosed(false); setSegCount(0)
  }

  // ── Zoom ─────────────────────────────────────────────────
  const zoomAt = factor => {
    const { scale, ox, oy } = viewRef.current
    const c = canvasRef.current
    const cx=c.width/2, cy=c.height/2
    const ix=(cx-ox)/scale, iy=(cy-oy)/scale
    const ns=clamp(scale*factor,0.02,40)
    viewRef.current={scale:ns,ox:cx-ix*ns,oy:cy-iy*ns}
    setZoomPct(Math.round(ns*100))
  }

  // ── Save / Load selection ────────────────────────────────
  const saveSelection = async () => {
    const data = JSON.stringify({
      mask:   { segs: clone(S.current.mask.segs),   closed: S.current.mask.closed },
      region: { segs: clone(S.current.region.segs), closed: S.current.region.closed },
    })
    const path = await invoke('pick_json_save_path', { defaultName: 'selecao.json' })
    if (!path) return
    await invoke('save_text_file', { content: data, path })
    setSelectionFile(path.split(/[\\/]/).pop())
  }

  const loadSelection = async () => {
    const path = await invoke('pick_json_file')
    if (!path) return
    try {
      const content = await invoke('load_text_file', { path })
      const data = JSON.parse(content)
      pushHistory()
      if (data.mask)   S.current.mask   = { segs: data.mask.segs   || [], closed: !!data.mask.closed }
      if (data.region) S.current.region = { segs: data.region.segs || [], closed: !!data.region.closed }
      S.current.placing = false; S.current.moving = null; S.current.movingAll = null
      const a = active()
      setClosed(a.closed); setSegCount(a.segs.length)
      setSelectionFile(path.split(/[\\/]/).pop())
    } catch (e) { console.error('Erro ao carregar seleção:', e) }
  }

  // ── Export ───────────────────────────────────────────────
  const exportMask = async () => {
    const b64 = generateMaskB64()
    const savePath = await invoke('pick_save_path', { defaultName: 'molde.png' })
    if (!savePath) return
    await invoke('save_mask_png', { base64Data: b64, outputPath: savePath })
    if (onMaskSaved) onMaskSaved(savePath)
  }

  const canExport = S.current?.mask?.segs?.length > 2 && S.current?.mask?.closed

  const hints = {
    mask: closed
      ? 'Máscara — arrastar dentro=mover tudo · mover ponto/handle · Alt+clique=converter · Ctrl+Z'
      : segCount===0
        ? 'Máscara — Clique=canto · Clique+arrastar=bezier · Alt+clique=converter · Enter=fechar'
        : `Máscara — ${segCount} pto(s) · clique no ⊙ para fechar · Backspace=apaga último · Esc=resetar`,
    region: closed
      ? 'Região — arrastar dentro=mover tudo · (fora desta região o pixel é preservado) · Alt+clique=converter · Ctrl+Z'
      : segCount===0
        ? 'Região de interação — Clique=ponto · Clique+arrastar=bezier · Enter=fechar'
        : `Região — ${segCount} pto(s) · clique no ⊙ para fechar · Backspace=apaga · Esc=resetar`,
  }

  return (
    <div className="mask-editor">

      {/* ── Layer controls ── */}
      <div className="mask-controls">
        <div className="mask-layer-row">
          <button className={`btn-layer-pick ${targetLabel?'loaded':''}`} onClick={pickTarget}>
            {targetLabel ? `✓ ${targetLabel}` : '📄 PNG a cortar'}
          </button>
          {targetLabel && (
            <label className="opacity-control">
              <input type="checkbox" checked={showTarget} onChange={e=>setShowTarget(e.target.checked)} />
              <input type="range" min="0.05" max="1" step="0.05" value={targetOp}
                onChange={e=>setTargetOp(+e.target.value)} disabled={!showTarget} />
            </label>
          )}
        </div>
        <div className="mask-layer-row">
          <button className={`btn-layer-pick ${templateLabel?'loaded':''}`} onClick={pickTemplate}>
            {templateLabel ? `✓ ${templateLabel}` : '📄 Molde de referência'}
          </button>
          {templateLabel && (
            <label className="opacity-control">
              <input type="checkbox" checked={showTemplate} onChange={e=>setShowTemplate(e.target.checked)} />
              <input type="range" min="0.05" max="1" step="0.05" value={templateOp}
                onChange={e=>setTemplateOp(+e.target.value)} disabled={!showTemplate} />
            </label>
          )}
        </div>

        {/* Save / load selection row */}
        <div className="mask-hint-row" style={{ borderTop: 'none', paddingTop: 0, marginTop: 0 }}>
          <div className="mask-btns">
            <button className="btn-reset-mask" onClick={saveSelection} title="Salvar caminhos editáveis como .json">
              💾 {selectionFile || 'Salvar seleção'}
            </button>
            <button className="btn-reset-mask" onClick={loadSelection} title="Carregar seleção salva anteriormente">
              📂 Carregar
            </button>
          </div>
        </div>

        {/* Mode toggle + hint + buttons */}
        <div className="mask-hint-row">
          <div className="mode-toggle">
            <button
              className={`mode-btn mask-mode ${drawMode==='mask' ? 'active' : ''}`}
              onClick={() => switchMode('mask')}
            >✏ Máscara</button>
            <button
              className={`mode-btn region-mode ${drawMode==='region' ? 'active' : ''}`}
              onClick={() => switchMode('region')}
            >⬡ Região</button>
          </div>
          <span className="mask-hint">{hints[drawMode]}</span>
          <div className="mask-btns">
            {closed && segCount > 2 && inputFolder && outputFolder && !autoProcessing && (
              <button className="btn-export-mask" onClick={triggerAutoProcess} title="Aplicar o molde em todos os PNGs da pasta de entrada">
                ▶ Processar agora
              </button>
            )}
            {canExport && <button className="btn-reset-mask" onClick={exportMask}>Salvar molde</button>}
            <button className="btn-reset-mask" onClick={resetActive}>Resetar</button>
            <button className="btn-reset-mask" onClick={resetAll} title="Resetar tudo (máscara + região)">✕ Tudo</button>
          </div>
        </div>
      </div>

      {/* ── Canvas ── */}
      <div ref={wrapRef} className="mask-canvas-wrap checker">
        <canvas
          ref={canvasRef}
          className="mask-canvas"
          style={{ display:'block', width:'100%', height:'100%' }}
          onMouseDown={onMouseDown}
          onMouseMove={onMouseMove}
          onMouseUp={onMouseUp}
          onMouseLeave={onMouseUp}
        />
        {!targetLabel && !templateLabel && (
          <div className="mask-empty-overlay">
            Importe o PNG a cortar e/ou o molde de referência para começar
          </div>
        )}
      </div>

      {/* ── Zoom bar ── */}
      <div className="zoom-bar-bottom">
        <button className="zoom-btn" onClick={() => zoomAt(1/1.25)}>−</button>
        <span className="zoom-pct">{zoomPct}%</span>
        <button className="zoom-btn" onClick={() => zoomAt(1.25)}>+</button>
        <button className="zoom-btn zoom-fit" onClick={fitView} title="Encaixar na tela">⊡</button>
      </div>

      {/* ── Auto-process feedback ── */}
      {(autoProcessing || autoResult) && (
        <div style={{ display:'flex', flexDirection:'column', gap:4, padding:'4px 2px', flexShrink:0 }}>
          {autoProcessing && (
            <>
              <div style={{ height:4, background:'var(--border)', borderRadius:2, overflow:'hidden' }}>
                <div style={{
                  width: autoProgress.total ? `${Math.round(autoProgress.current/autoProgress.total*100)}%` : '0%',
                  height:'100%', background:'var(--accent)', borderRadius:2, transition:'width .1s'
                }}/>
              </div>
              <span style={{ fontSize:11, color:'var(--text-dim)' }}>
                ⚙ Processando… {autoProgress.current}/{autoProgress.total}
                {autoProgress.filename ? ` — ${autoProgress.filename}` : ''}
              </span>
            </>
          )}
          {autoResult && !autoProcessing && (
            <span style={{ fontSize:12, color: autoResult.errors?.length ? 'var(--err)' : 'var(--ok)' }}>
              {autoResult.errors?.length
                ? `⚠ ${autoResult.processed} ok · ${autoResult.errors.length} erro(s)`
                : `✓ ${autoResult.processed} arquivo(s) processado(s) → pasta de saída`}
            </span>
          )}
        </div>
      )}
      {(!inputFolder || !outputFolder) && closed && segCount > 2 && !autoProcessing && (
        <span style={{ fontSize:11, color:'var(--text-dim)', padding:'2px 0' }}>
          ℹ Defina {!inputFolder && !outputFolder ? 'as pastas de entrada e saída' : !inputFolder ? 'a pasta de entrada' : 'a pasta de saída'} na barra lateral para processar automaticamente
        </span>
      )}

      <div className="mask-legend">
        <span><span style={{color:MASK_COLOR}}>●</span> máscara</span>
        <span><span style={{color:REGION_COLOR}}>●</span> região</span>
        <span>suave=círculo · canto=diamante</span>
        <span>Alt+clique=converter · Alt+handle=independente · Scroll=zoom · Espaço+drag=pan</span>
      </div>
    </div>
  )
}
