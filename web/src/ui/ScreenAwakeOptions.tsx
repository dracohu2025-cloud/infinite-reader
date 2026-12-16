import { t } from '../i18n'
import { SCREEN_AWAKE_OPTIONS } from '../settings'
import { useReader } from '../store/useReader'
import { isScreenWakeLockSupported } from './screenWakeLock'

export function ScreenAwakeOptions() {
  const minutes = useReader((s) => s.screenAwakeMinutes)
  const setMinutes = useReader((s) => s.setScreenAwakeMinutes)
  const supported = isScreenWakeLockSupported()
  const label = t('Keep screen awake')
  return (
    <section className="appearance-section awake-options">
      <h2>{label}</h2>
      <div
        className="awake-group"
        role="radiogroup"
        aria-label={label}
        onKeyDown={(e) => {
          if (!supported) return
          const forward = e.key === 'ArrowRight' || e.key === 'ArrowDown'
          const backward = e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          if (!forward && !backward && e.key !== 'Home' && e.key !== 'End') return
          e.preventDefault()
          e.stopPropagation()
          const current = SCREEN_AWAKE_OPTIONS.findIndex((item) => item.id === minutes)
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? SCREEN_AWAKE_OPTIONS.length - 1
            : (current + (forward ? 1 : -1) + SCREEN_AWAKE_OPTIONS.length) % SCREEN_AWAKE_OPTIONS.length
          setMinutes(SCREEN_AWAKE_OPTIONS[next].id)
          e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus()
        }}
      >
        {SCREEN_AWAKE_OPTIONS.map((option) => {
          const on = minutes === option.id
          const title = option.id === 0
            ? t('Follow system (off)')
            : t('Keep screen awake for {0} minutes', option.id)
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={on}
              aria-label={title}
              title={title}
              tabIndex={on ? 0 : -1}
              disabled={!supported}
              className={on ? 'on' : ''}
              data-screen-awake={option.id}
              onClick={() => setMinutes(option.id)}
            >
              {t(option.label)}
            </button>
          )
        })}
      </div>
      <p>
        {!supported
          ? t('Screen wake lock is not supported in this browser.')
          : minutes === 0
            ? t('Uses your device’s automatic screen lock timer.')
            : t('Returns to system sleep after {0} min of inactivity while reading.', minutes)}
      </p>
    </section>
  )
}
