import { useCallback, useEffect, useState } from 'react'

// Left-hand sidebar resize (the document's section list). Drag its right edge to resize; double-click the edge to go
// back to the default width. The chosen width is remembered between sessions, like the right-hand panels'.

const STORAGE_KEY = 'clinwrite.sectionNavWidth'

export function useResizableSidebar(opts: { defaultWidth: number; minWidth: number; maxWidth: number }) {
  const { defaultWidth, minWidth, maxWidth } = opts
  // Never wider than half the window, so the editor keeps room.
  const clamp = useCallback(
    (w: number) => Math.round(Math.min(Math.max(minWidth, Math.min(maxWidth, window.innerWidth / 2)), Math.max(minWidth, w))),
    [minWidth, maxWidth],
  )
  const [width, setWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem(STORAGE_KEY))
      if (Number.isFinite(saved) && saved > 0) return clamp(saved)
    } catch { /* storage unavailable — default width */ }
    return defaultWidth
  })
  const [dragging, setDragging] = useState<{ startX: number; startW: number } | null>(null)

  const remember = (w: number) => {
    try { window.localStorage.setItem(STORAGE_KEY, String(w)) } catch { /* width just isn't remembered */ }
  }

  useEffect(() => {
    if (!dragging) return
    let last = dragging.startW
    const onMove = (e: MouseEvent) => { last = clamp(dragging.startW + e.clientX - dragging.startX); setWidth(last) }
    const onUp = () => { setDragging(null); remember(last) }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.document.body.style.userSelect = 'none'
    window.document.body.style.cursor = 'ew-resize'
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.document.body.style.userSelect = ''
      window.document.body.style.cursor = ''
    }
  }, [dragging, clamp])

  const startDrag = (clientX: number) => setDragging({ startX: clientX, startW: width })
  const reset = () => { setWidth(defaultWidth); remember(defaultWidth) }

  return { width, dragging: dragging !== null, startDrag, reset }
}
