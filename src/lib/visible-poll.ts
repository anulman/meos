// SPDX-License-Identifier: Apache-2.0
type Visibility = Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>

/** Schedule the next check after the current one finishes, only while visible. */
export function startVisiblePoll(check: (signal: AbortSignal) => Promise<void>, interval: number, visibility: Visibility = document) {
 const controller = new AbortController()
 let running = false
 let timer: ReturnType<typeof setTimeout> | undefined
 const clearTimer = () => { clearTimeout(timer); timer = undefined }
 async function run() {
  if (controller.signal.aborted || running || visibility.hidden) return
  running = true
  try {
   await check(controller.signal)
  } finally {
   running = false
   if (!controller.signal.aborted && !visibility.hidden) timer = setTimeout(() => void run(), interval)
  }
 }
 function onVisibilityChange() {
  clearTimer()
  if (!visibility.hidden) void run()
 }
 visibility.addEventListener('visibilitychange', onVisibilityChange)
 void run()
 return () => {
  controller.abort()
  clearTimer()
  visibility.removeEventListener('visibilitychange', onVisibilityChange)
 }
}
