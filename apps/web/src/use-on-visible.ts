import { type RefObject, useEffect, useEffectEvent, useRef } from 'react'

/**
 * Calls `onVisible` when the returned ref's element comes within `margin` of
 * `root` (the viewport by default). `version` re-arms the observer: if the
 * element is still in view after a page loads, it fires again.
 */
export function useOnVisible(
  onVisible: () => void,
  {
    enabled,
    version,
    root,
    margin = '300px',
  }: { enabled: boolean; version: number; root?: RefObject<HTMLElement | null>; margin?: string },
) {
  const ref = useRef<HTMLDivElement>(null)
  const fire = useEffectEvent(onVisible)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` deliberately re-arms the observer.
  useEffect(() => {
    const target = ref.current
    if (!target || !enabled) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) fire()
      },
      { root: root?.current ?? null, rootMargin: margin },
    )
    observer.observe(target)
    return () => observer.disconnect()
  }, [enabled, version, root, margin])
  return ref
}
