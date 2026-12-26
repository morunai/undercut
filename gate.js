// The dark sheet: solid at the top, fading out over the track. It slides up to leave the track, or down to darken all for the film.
const $ = (s) => document.querySelector(s), hero = $('#hero'), video = $('#gate video'), quick = matchMedia('(prefers-reduced-motion: reduce)').matches, wait = (ms) => new Promise((f) => setTimeout(f, quick ? 0 : ms))
let turn = 0
const go = (at, seen) => { hero.dataset.gate = at; turn++; dispatchEvent(new CustomEvent('gate', { detail: { at, seen } })); return turn }
async function film() {
  const n = go('film'); video.currentTime = 0; await video.play().then(() => video.pause()).catch(() => {}) // the click is what lets it play aloud later
  await wait(700); if (n !== turn) return
  hero.classList.add('show'); video.play().catch(() => {}); $('#skip').focus({ preventScroll: true })
}
async function track() {
  const at = hero.dataset.gate; if (at === 'track') return
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => {}); if (video.webkitDisplayingFullscreen) video.webkitExitFullscreen()
  hero.classList.remove('show'); video.pause(); if (at === 'film') await wait(280); go('track', at === 'film'); $('#watch').focus({ preventScroll: true })
}
$('#yes').onclick = $('#watch').onclick = film; $('#no').onclick = $('#skip').onclick = track; video.onended = track
// no film to be had (offline, taken down): the track instead of a black screen, and no button that leads nowhere
video.querySelector('source:last-of-type').addEventListener('error', () => { $('#yes').hidden = $('#watch').hidden = true; if (hero.dataset.gate === 'film') track() })
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !document.fullscreenElement) track() })
if (new URLSearchParams(location.search).has('t')) hero.dataset.gate = 'track'

// where you are on the page: the car on the rail drives with the scroll, from stop to stop
const nav = $('#rail'), rail = [...nav.querySelectorAll('a')], parts = rail.map((a) => $(a.hash)), car = nav.querySelector('.car')
let tops = [], stops = [], due = 0
const measure = () => { tops = parts.map((p) => p.getBoundingClientRect().top + scrollY - innerHeight * .5); tops[0] = 0; const end = document.documentElement.scrollHeight - innerHeight; tops = tops.map((t, i) => Math.min(t, end - (parts.length - 1 - i))); stops = rail.map((a) => a.offsetTop + a.offsetHeight / 2); mark() }
const mark = () => {
  due = 0; let at = 0; tops.forEach((t, i) => { if (scrollY >= t - 1) at = i })
  const f = at < tops.length - 1 ? Math.max(0, Math.min(1, (scrollY - tops[at]) / (tops[at + 1] - tops[at]))) : 0, ease = f * f * (3 - 2 * f)
  car.style.transform = `translateY(-50%) translateY(${(stops[at] + ((stops[at + 1] ?? stops[at]) - stops[at]) * ease).toFixed(1)}px)`
  nav.dataset.at = parts[at].id; rail.forEach((a, i) => i === at ? a.setAttribute('aria-current', 'true') : a.removeAttribute('aria-current'))
}
addEventListener('scroll', () => { due ||= requestAnimationFrame(mark) }, { passive: true }); addEventListener('resize', measure); new ResizeObserver(measure).observe($('main')); measure()

$('#copy').onclick = async (e) => { const b = e.currentTarget, code = b.previousElementSibling; try { await navigator.clipboard.writeText(code.textContent); b.textContent = 'Copied' } catch { getSelection().selectAllChildren(code); b.textContent = 'Press ⌘C' } setTimeout(() => { b.textContent = 'Copy' }, 1800) }
