import { useEffect, useRef } from 'react'
import { createScreenWakeLockController, type ScreenWakeLockController } from './screenWakeLock'

export function useScreenWakeLock(active: boolean, minutes: number) {
  const controllerRef = useRef<ScreenWakeLockController | null>(null)
  useEffect(() => {
    const controller = createScreenWakeLockController()
    controllerRef.current = controller
    return () => {
      controller.destroy()
      controllerRef.current = null
    }
  }, [])
  useEffect(() => {
    controllerRef.current?.update({ active, minutes })
  }, [active, minutes])
}
