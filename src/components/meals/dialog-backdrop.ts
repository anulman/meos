// SPDX-License-Identifier: Apache-2.0
import { useRef, type MouseEvent, type PointerEvent } from 'react'

function outside(event: MouseEvent<HTMLDialogElement>) {
  const { left, top, right, bottom } = event.currentTarget.getBoundingClientRect()
  return event.target === event.currentTarget &&
    (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom)
}

export function useDialogBackdrop(close: () => void) {
  const start = useRef<{ id: number; x: number; y: number } | undefined>(undefined)
  const completed = useRef(false)
  const moved = (event: PointerEvent<HTMLDialogElement>) => start.current?.id === event.pointerId &&
    Math.hypot(event.clientX - start.current.x, event.clientY - start.current.y) > 10
  return {
    onPointerDown(event: PointerEvent<HTMLDialogElement>) {
      completed.current = false
      start.current = event.isPrimary && event.button === 0 && outside(event)
        ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined
    },
    onPointerMove(event: PointerEvent<HTMLDialogElement>) {
      if (moved(event)) start.current = undefined
    },
    onPointerCancel() {
      start.current = undefined
      completed.current = false
    },
    onPointerUp(event: PointerEvent<HTMLDialogElement>) {
      completed.current = start.current?.id === event.pointerId && !moved(event) && outside(event)
      start.current = undefined
    },
    onClick(event: MouseEvent<HTMLDialogElement>) {
      const dismiss = completed.current && event.detail > 0 && outside(event)
      completed.current = false
      if (dismiss) close()
    },
  }
}
