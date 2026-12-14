import '@fontsource-variable/inter'
import '@fontsource-variable/noto-sans-sc'
import './styles.css'

const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
const screens = [...document.querySelectorAll<HTMLElement>('[data-shot]')]
const label = document.querySelector<HTMLElement>('[data-shot-label]')
const name = document.querySelector<HTMLElement>('[data-shot-name]')
const count = document.querySelector<HTMLElement>('[data-count]')
const total = document.querySelector<HTMLElement>('[data-total]')
const timecode = document.querySelector<HTMLElement>('[data-timecode]')
const bottom = document.querySelector<HTMLElement>('.bar-bottom')
const pad = (n: number) => String(n).padStart(2, '0')

if (total) total.textContent = pad(screens.length)

/** Hard cuts: the bar, the counter and the timecode follow whichever screen is on. */
function startTracker() {
  let active = -1
  const show = (index: number) => {
    if (index === active) return
    active = index
    const screen = screens[index]
    if (label) label.textContent = `SHOT ${pad(index)}`
    if (name) name.textContent = screen.dataset.name ?? ''
    if (count) count.textContent = pad(index)
    if (timecode) {
      const seconds = Math.round(index * 7 + 3)
      timecode.textContent = `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}`
    }
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const screen = entry.target as HTMLElement
      if (entry.isIntersecting) {
        screen.dataset.in = 'true'
        show(screens.indexOf(screen))
      }
      for (const video of screen.querySelectorAll('video')) {
        if (entry.isIntersecting && !reduced) void video.play().catch(() => undefined)
        else video.pause()
      }
    }
  }, { threshold: 0.45 })
  for (const screen of screens) observer.observe(screen)

  const onScroll = () => {
    const range = document.documentElement.scrollHeight - window.innerHeight
    bottom?.style.setProperty('--reel', range > 0 ? (window.scrollY / range).toFixed(4) : '0')
  }
  window.addEventListener('scroll', onScroll, { passive: true })
  onScroll()
}

/** The montage shot cuts between three real frames on a timer, like a trailer's quick cuts. */
function startMontage() {
  const section = document.querySelector<HTMLElement>('.shot-montage')
  const frames = [...(section?.querySelectorAll<HTMLElement>('.montage-frame') ?? [])]
  if (!section || frames.length < 2) return
  let index = 0, visible = false
  const cut = () => {
    frames.forEach((frame, i) => { if (i === index) frame.dataset.on = 'true'; else delete frame.dataset.on })
    index = (index + 1) % frames.length
  }
  cut()
  if (reduced) return
  const observer = new IntersectionObserver(entries => { visible = entries[0].isIntersecting }, { threshold: 0.5 })
  observer.observe(section)
  setInterval(() => { if (visible && !document.hidden) cut() }, 1700)
}

startTracker()
startMontage()
