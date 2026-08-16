/**
 * dsh-video-bg browser half: mounts a fixed, GPU-friendly animated backdrop
 * behind the dsh web GUI.
 *
 * Design notes:
 * - The layer sits at z-index -2: above the body backdrop, below the
 *   skin-center backdrop blur element (-1), below the app content. The
 *   skin-center background controls keep working — occlusion is read from
 *   `--dsw-skin-scrim` on the body (same variable the whale-song /
 *   blue-fantasy skins read), and the backdrop blur element samples this
 *   layer automatically.
 * - Playback is muted by default (browser autoplay policy requires it for
 *   unmuted playback); a small floating control (bottom-right) carries a
 *   restore-original button, play/stop, mute, one occlusion slider and a
 *   volume slider, all remembered in localStorage. Unmuting happens within
 *   a click (a user gesture, which the policy permits).
 * - The restore button turns the whole video background OFF (video layer +
 *   translucency removed), returning the exact original look; click again
 *   to bring it back.
 * - The single occlusion slider (背景遮挡) walks the whole see-through ->
 *   blocked range: 0 = most transparent, the same level as the aionui right
 *   panel (surfaces keep their tuned translucent alpha, no veil); 100 =
 *   fully occluded, the background completely blocked (surfaces fully
 *   opaque + a full veil). It drives `--dsh-video-bg-scale` (surface alpha
 *   incl. text backgrounds) and `--dsw-skin-scrim` (veil) in sync. The
 *   aionui right panel keeps its own unmodified look — only the main
 *   interface follows the slider.
 * - The video pauses while the tab is hidden (decode drops to zero — the
 *   biggest GPU/CPU win for an always-on backdrop) and resumes on return.
 * - `prefers-reduced-motion` users get the static veil only — no playback.
 * - All writes are retracted on fiber dispose.
 */
import type { Context } from '@deepseek-ai/cordis'

/** Route the host half serves the packaged video from. */
const VIDEO_URL = '/api/video-bg/video.mp4'

/** localStorage key remembering the user's mute preference. */
const MUTE_KEY = 'dsh-video-bg.muted'

/** localStorage key remembering the user's volume preference (0-100). */
const VOLUME_KEY = 'dsh-video-bg.volume'

/** localStorage key remembering whether the user stopped playback. */
const PAUSED_KEY = 'dsh-video-bg.paused'

/** localStorage key remembering whether the video background is enabled. */
const VIDEO_ENABLED_KEY = 'dsh-video-bg.enabled'

/** localStorage key remembering the backdrop occlusion (0-100, 0 = transparent like the right panel). */
const OCCLUSION_KEY = 'dsh-video-bg.occlusion'

/** Occlusion variable written by the skin-center background control. */
const SCRIM_VAR = '--dsw-skin-scrim'

/** Users who prefer reduced motion never get playback. */
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

/** Speaker icon (audio on). */
const SPEAKER_ON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>'

/** Muted speaker icon (audio off). */
const SPEAKER_OFF_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z"/><line x1="16" y1="9" x2="22" y2="15"/><line x1="22" y1="9" x2="16" y2="15"/></svg>'

/** Play icon (stopped state). */
const PLAY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>'

/** Pause icon (playing state). */
const PAUSE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>'

/** Monitor icon (video background enabled). */
const VIDEO_ON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="18" x2="12" y2="21"/></svg>'

/** Monitor-with-slash icon (video background off, original look restored). */
const VIDEO_OFF_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="18" x2="12" y2="21"/><line x1="3" y1="3" x2="21" y2="21"/></svg>'

/**
 * Readability scrim for see-through mode — the video stays bright and
 * prominent; the veil only adds a light fog (the skin-center occlusion
 * slider can darken further).
 */
function brightScrim(dark: boolean): string {
  return dark
    ? 'linear-gradient(rgba(6,14,36,0.15) 0%, rgba(9,19,45,0.2) 60%, rgba(13,26,58,0.26) 100%)'
    : 'linear-gradient(rgba(240,246,252,0) 0%, rgba(234,241,250,0.03) 55%, rgba(228,237,249,0.06) 100%)'
}

/**
 * See-through stylesheet. Scoped under `body[data-dsh-video-bg]` (set by the
 * plugin), so the rules are inert when the video background is off. Every
 * surface alpha is driven by ONE variable — `--dsh-video-bg-scale` (0..1,
 * written live by the opacity slider):
 *   alpha = <base-alpha> + (1 - <base-alpha>) * scale
 * so slider 0 keeps the tuned translucent look (the same see-through level
 * as the aionui right panel), and slider 100 is FULLY opaque — the
 * background is completely blocked. No other software behaviour changes;
 * the override lives entirely in this stylesheet.
 *
 * Coverage: the official shell's `--dsw-alias-bg-*` surfaces (panes, masks,
 * overlays, markdown/code blocks) and the `--dsw-specific-*` text
 * backgrounds (message bubbles, input box, sidebar), plus `#root`. The
 * aionui right panel is deliberately NOT remapped — it keeps its own
 * unmodified look while the main interface follows the slider. Values
 * mirror the whale-song skin's tuned light/dark sets.
 *
 * Selectors carry an `html` prefix so their specificity (0,2,1 / 0,3,1)
 * beats any skin's own body-scoped remap (0,1,1 / 0,2,1) regardless of
 * stylesheet order — an opaque skin like qq98 paints `#root` and the tokens
 * with its own values, and see-through mode must win over it.
 */
const TRANSLUCENT_CSS = `
html body[data-dsh-video-bg] [id='root'] { background: transparent; }
html body[data-dsh-video-bg] {
  --dsw-alias-bg-base: rgb(255 255 255 / calc(0.42 + 0.58 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-layer-1: rgb(244 248 253 / calc(0.48 + 0.52 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-layer-2: rgb(235 242 250 / calc(0.52 + 0.48 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-layer-3: rgb(226 236 248 / calc(0.55 + 0.45 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-mask-1: rgb(10 30 74 / calc(0.42 + 0.58 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-mask-2: rgb(10 30 74 / calc(0.2 + 0.8 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-mask-3: rgb(10 30 74 / calc(0.5 + 0.5 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-mask-photo: rgb(6 14 36 / calc(0.88 + 0.12 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-module-platform: rgb(235 242 250 / calc(0.52 + 0.48 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-multi-select: rgb(217 233 245 / calc(0.8 + 0.2 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-overlay: rgb(240 246 252 / calc(0.92 + 0.08 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-skeleton: rgb(10 30 74 / calc(0.06 + 0.94 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-citation: rgb(235 242 250 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-code-block-banner: rgb(244 248 253 / calc(0.58 + 0.42 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-code-block: rgb(244 248 253 / calc(0.58 + 0.42 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-code-segment-selected: rgb(255 255 255 / calc(0.8 + 0.2 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-code-segment-unselected: rgb(240 246 252 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-inline-code: rgb(227 236 246 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-placeholder: rgb(244 248 253 / calc(0.58 + 0.42 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-tag: rgb(227 236 246 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-specific-bubble: rgb(237 243 254 / calc(0.55 + 0.45 * var(--dsh-video-bg-scale)));
  --dsw-specific-bubble-highlight: rgb(228 237 253 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-specific-input-major: rgb(255 255 255 / calc(0.55 + 0.45 * var(--dsh-video-bg-scale)));
  --dsw-specific-login-input: rgb(249 250 251 / calc(0.5 + 0.5 * var(--dsh-video-bg-scale)));
  --dsw-specific-selector: rgb(245 246 247 / calc(0.52 + 0.48 * var(--dsh-video-bg-scale)));
  --dsw-specific-tip: rgb(245 246 247 / calc(0.52 + 0.48 * var(--dsh-video-bg-scale)));
  --dsw-specific-sidebar-fill: rgb(249 250 251 / calc(0.5 + 0.5 * var(--dsh-video-bg-scale)));
  --dsw-specific-sidebar-nav-item-active: rgb(235 238 242 / calc(0.55 + 0.45 * var(--dsh-video-bg-scale)));
  --dsw-specific-sidebar-nav-item-hover: rgb(241 243 245 / calc(0.48 + 0.52 * var(--dsh-video-bg-scale)));
  --dsw-specific-sidebar-nav-item-active-accent: rgb(228 237 253 / calc(0.5 + 0.5 * var(--dsh-video-bg-scale)));
  --dsw-alias-border-inverted2: rgba(255, 255, 255, 0.6);
  --dsw-alias-border-inverted: rgba(255, 255, 255, 0.4);
  --dsw-alias-border-l1: rgba(26, 58, 122, 0.15);
  --dsw-alias-border-l2-darkmode-thin: rgba(26, 58, 122, 0.2);
  --dsw-alias-border-l2: rgba(26, 58, 122, 0.22);
  --dsw-alias-border-l3: rgba(26, 58, 122, 0.32);
  --dsw-alias-border-l4: rgba(26, 58, 122, 0.42);
}
html body[data-dsh-video-bg][data-ds-dark-theme] {
  --dsw-alias-bg-base: rgb(8 20 52 / calc(0.5 + 0.5 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-layer-1: rgb(18 36 76 / calc(0.55 + 0.45 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-layer-2: rgb(23 44 88 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-layer-3: rgb(28 52 100 / calc(0.64 + 0.36 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-mask-1: rgb(0 0 0 / calc(0.55 + 0.45 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-mask-2: rgb(0 0 0 / calc(0.3 + 0.7 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-mask-3: rgb(0 0 0 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-mask-photo: rgb(4 10 26 / calc(0.9 + 0.1 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-module-platform: rgb(23 44 88 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-multi-select: rgb(34 62 122 / calc(0.8 + 0.2 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-overlay: rgb(18 36 76 / calc(0.92 + 0.08 * var(--dsh-video-bg-scale)));
  --dsw-alias-bg-skeleton: rgb(255 255 255 / calc(0.06 + 0.94 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-citation: rgb(23 44 88 / calc(0.62 + 0.38 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-code-block-banner: rgb(12 26 62 / calc(0.66 + 0.34 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-code-block: rgb(12 26 62 / calc(0.66 + 0.34 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-code-segment-selected: rgb(28 52 100 / calc(0.75 + 0.25 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-code-segment-unselected: rgb(18 36 76 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-inline-code: rgb(16 33 71 / calc(0.62 + 0.38 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-placeholder: rgb(18 36 76 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-alias-markdown-tag: rgb(16 33 71 / calc(0.62 + 0.38 * var(--dsh-video-bg-scale)));
  --dsw-specific-bubble: rgb(44 44 46 / calc(0.64 + 0.36 * var(--dsh-video-bg-scale)));
  --dsw-specific-bubble-highlight: rgb(67 69 74 / calc(0.7 + 0.3 * var(--dsh-video-bg-scale)));
  --dsw-specific-input-major: rgb(44 44 46 / calc(0.64 + 0.36 * var(--dsh-video-bg-scale)));
  --dsw-specific-login-input: rgb(27 27 28 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-specific-selector: rgb(53 54 56 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-specific-tip: rgb(53 54 56 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-specific-sidebar-fill: rgb(27 27 28 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-specific-sidebar-nav-item-active: rgb(67 69 74 / calc(0.64 + 0.36 * var(--dsh-video-bg-scale)));
  --dsw-specific-sidebar-nav-item-hover: rgb(44 44 46 / calc(0.58 + 0.42 * var(--dsh-video-bg-scale)));
  --dsw-specific-sidebar-nav-item-active-accent: rgb(53 54 56 / calc(0.6 + 0.4 * var(--dsh-video-bg-scale)));
  --dsw-alias-border-inverted2: rgba(255, 255, 255, 0.6);
  --dsw-alias-border-inverted: rgba(255, 255, 255, 0.4);
  --dsw-alias-border-l1: rgba(168, 200, 232, 0.12);
  --dsw-alias-border-l2-darkmode-thin: rgba(168, 200, 232, 0.15);
  --dsw-alias-border-l2: rgba(168, 200, 232, 0.18);
  --dsw-alias-border-l3: rgba(168, 200, 232, 0.26);
  --dsw-alias-border-l4: rgba(168, 200, 232, 0.34);
}
`

/**
 * Mount the animated backdrop.
 * @param ctx - owning context (the effect lifecycle owns retraction).
 */
export function apply(ctx: Context): void {
  const body = document.body
  const reducedMotion = matchMedia(REDUCED_MOTION_QUERY).matches

  const container = document.createElement('div')
  container.setAttribute('aria-hidden', 'true')
  container.style.cssText = 'position:fixed;inset:0;z-index:-2;pointer-events:none;overflow:hidden'

  const video = document.createElement('video')
  video.muted = true
  video.loop = true
  video.playsInline = true
  video.autoplay = true
  video.preload = reducedMotion ? 'none' : 'auto'
  video.disablePictureInPicture = true
  video.src = VIDEO_URL
  // Slight overscan hides the backdrop-filter seam at the blur element edge.
  video.style.cssText = 'width:100%;height:100%;object-fit:cover;transform:scale(1.01)'

  // Restore the user's mute preference (default: muted).
  const stored = localStorage.getItem(MUTE_KEY)
  video.muted = stored === null ? true : stored !== '0'

  // Restore the user's volume preference (default: 100%).
  const storedVolume = localStorage.getItem(VOLUME_KEY)
  if (storedVolume !== null) {
    const volume = Number(storedVolume) / 100
    if (Number.isFinite(volume)) video.volume = Math.max(0, Math.min(1, volume))
  }

  // Restore the user's playback preference (default: playing; a stopped
  // backdrop stays stopped across reloads).
  let userPaused = localStorage.getItem(PAUSED_KEY) === '1'

  // Video background master switch: ON by default; OFF restores the exact
  // original look (no video layer, no translucency).
  let videoEnabled = localStorage.getItem(VIDEO_ENABLED_KEY) !== '0'

  // Single background-occlusion knob (背景遮挡): 0 = most transparent, the
  // same see-through level as the aionui right panel (surfaces keep their
  // tuned translucent alpha and no veil darkens the video — bright, clear);
  // 100 = fully occluded, the background is completely blocked (surfaces
  // become fully opaque AND a full veil covers the video). Drives both
  // --dsh-video-bg-scale (surface alpha) and --dsw-skin-scrim (veil) in
  // sync, so one slider walks the whole see-through -> blocked range.
  let occlusion = Number(localStorage.getItem(OCCLUSION_KEY))
  if (!Number.isFinite(occlusion)) {
    const existing = body.style.getPropertyValue(SCRIM_VAR).trim()
    const parsed = Number(existing)
    occlusion = Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) : 0
  }
  occlusion = Math.max(0, Math.min(100, Math.round(occlusion)))
  const applyOcclusion = (): void => {
    body.style.setProperty('--dsh-video-bg-scale', String(occlusion / 100))
    body.style.setProperty(SCRIM_VAR, String(occlusion / 100))
  }
  applyOcclusion()

  const styleTag = document.createElement('style')
  styleTag.dataset.pluginCssOwner = 'dsh-video-bg-translucency'
  styleTag.textContent = TRANSLUCENT_CSS
  document.head.append(styleTag)
  const applyTranslucency = (): void => {
    if (videoEnabled) body.dataset.dshVideoBg = ''
    else delete body.dataset.dshVideoBg
    container.style.display = videoEnabled ? '' : 'none'
    if (!videoEnabled) video.pause()
  }
  applyTranslucency()

  const veil = document.createElement('div')
  veil.setAttribute('aria-hidden', 'true')
  veil.style.cssText = 'position:absolute;inset:0'
  const applyVeil = (): void => {
    const dark = body.dataset.dsDarkTheme !== undefined
    // With see-through surfaces the video stays bright; the veil only adds a
    // light readability fog (skin-center occlusion can darken further).
    veil.style.background =
      `linear-gradient(rgba(6,14,36,var(${SCRIM_VAR},0)) 0%, rgba(6,14,36,var(${SCRIM_VAR},0)) 100%), ${brightScrim(dark)}`
  }
  applyVeil()

  container.append(video, veil)

  // Pause decode while the tab is hidden; resume on return (unless the user
  // prefers reduced motion or stopped playback themselves).
  const onVisibility = (): void => {
    if (document.hidden) {
      video.pause()
    } else if (!reducedMotion && !userPaused && !video.ended) {
      void video.play().catch(() => {})
    }
  }
  document.addEventListener('visibilitychange', onVisibility)

  // Rebuild the veil when the base theme system flips dark/light.
  const themeObserver = new MutationObserver(applyVeil)
  themeObserver.observe(body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })

  body.append(container)

  // Best-effort playback; a rejection (autoplay policy edge) must not throw.
  if (!reducedMotion && !userPaused) void video.play().catch(() => {})

  // Floating audio control (bottom-right): play/stop, mute toggle and a
  // volume slider. Only meaningful when playback can run; hidden for
  // reduced-motion users.
  let control: HTMLDivElement | null = null
  let playButton: HTMLButtonElement | null = null
  let videoButton: HTMLButtonElement | null = null
  let toggle: HTMLButtonElement | null = null
  const paintPlay = (): void => {
    if (playButton === null) return
    playButton.innerHTML = userPaused ? PLAY_SVG : PAUSE_SVG
    playButton.title = userPaused
      ? 'Background video: stopped (click to play)'
      : 'Background video: playing (click to stop)'
    playButton.setAttribute('aria-label', playButton.title)
  }
  const paintVideo = (): void => {
    if (videoButton === null) return
    videoButton.innerHTML = videoEnabled ? VIDEO_ON_SVG : VIDEO_OFF_SVG
    videoButton.title = videoEnabled
      ? 'Background video: on (click to restore the original background)'
      : 'Background video: off, original background restored (click to show video)'
    videoButton.setAttribute('aria-label', videoButton.title)
  }
  const paintMute = (): void => {
    if (toggle === null) return
    const muted = video.muted
    toggle.innerHTML = muted ? SPEAKER_OFF_SVG : SPEAKER_ON_SVG
    toggle.title = muted
      ? 'Background audio: off (click to unmute)'
      : 'Background audio: on (click to mute)'
    toggle.setAttribute('aria-label', toggle.title)
  }
  if (!reducedMotion) {
    control = document.createElement('div')
    control.setAttribute('role', 'group')
    control.style.cssText = [
      'position:fixed;right:14px;bottom:14px;z-index:2147483000;',
      'display:flex;flex-direction:column;gap:4px;padding:4px 6px;',
      'border-radius:12px;border:1px solid rgba(127,127,127,0.35);',
      'background:rgba(16,24,40,0.45);box-shadow:0 1px 4px rgba(0,0,0,0.25);',
      'backdrop-filter:blur(2px)',
    ].join('')
    const row1 = document.createElement('div')
    row1.style.cssText = 'display:flex;align-items:center;gap:6px'
    let progressRow: HTMLDivElement | null = null

    toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.style.cssText = [
      'width:26px;height:26px;border-radius:50%;border:none;',
      'background:transparent;color:#e8ecf4;cursor:pointer;',
      'display:flex;align-items:center;justify-content:center;padding:0',
    ].join('')
    toggle.addEventListener('click', () => {
      video.muted = !video.muted
      if (!video.muted && !userPaused) void video.play().catch(() => {})
      localStorage.setItem(MUTE_KEY, video.muted ? '1' : '0')
      paintMute()
    })

    playButton = document.createElement('button')
    playButton.type = 'button'
    playButton.style.cssText = [
      'width:26px;height:26px;border-radius:50%;border:none;',
      'background:transparent;color:#e8ecf4;cursor:pointer;',
      'display:flex;align-items:center;justify-content:center;padding:0',
    ].join('')
    playButton.addEventListener('click', () => {
      userPaused = !userPaused
      if (userPaused) video.pause()
      else void video.play().catch(() => {})
      localStorage.setItem(PAUSED_KEY, userPaused ? '1' : '0')
      paintPlay()
    })

    videoButton = document.createElement('button')
    videoButton.type = 'button'
    videoButton.style.cssText = [
      'width:26px;height:26px;border-radius:50%;border:none;',
      'background:transparent;color:#e8ecf4;cursor:pointer;',
      'display:flex;align-items:center;justify-content:center;padding:0',
    ].join('')
    videoButton.addEventListener('click', () => {
      videoEnabled = !videoEnabled
      localStorage.setItem(VIDEO_ENABLED_KEY, videoEnabled ? '1' : '0')
      applyTranslucency()
      if (progressRow !== null) progressRow.style.display = videoEnabled ? '' : 'none'
      if (videoEnabled && !userPaused && !reducedMotion) void video.play().catch(() => {})
      paintVideo()
    })

    const occSlider = document.createElement('input')
    occSlider.type = 'range'
    occSlider.min = '0'
    occSlider.max = '100'
    occSlider.step = '1'
    occSlider.value = String(occlusion)
    occSlider.style.cssText = 'width:80px;height:20px;margin:0;cursor:pointer;accent-color:#7aa2f7'
    occSlider.setAttribute('aria-label', 'Background occlusion (0 = transparent like the right panel, 100 = fully blocked)')
    occSlider.title = '背景遮挡: 0 = most transparent (same see-through level as the right panel), 100 = fully occluded (background completely blocked)'
    const occLabel = document.createElement('span')
    occLabel.style.cssText = 'min-width:26px;font-size:10px;line-height:1;color:#9fb2cc;text-align:center;user-select:none;font-variant-numeric:tabular-nums'
    const paintOccLabel = (): void => {
      occLabel.textContent = `${occSlider.value}%`
      occLabel.title = occSlider.value === '0'
        ? 'Occlusion: most transparent, same level as the right panel'
        : occSlider.value === '100'
          ? 'Occlusion: fully blocked, background completely hidden'
          : `Occlusion: ${occSlider.value}% (100 = fully blocked)`
    }
    occSlider.addEventListener('input', () => {
      occlusion = Number(occSlider.value)
      localStorage.setItem(OCCLUSION_KEY, String(occlusion))
      applyOcclusion()
      paintOccLabel()
    })
    paintOccLabel()

    const volumeSlider = document.createElement('input')
    volumeSlider.type = 'range'
    volumeSlider.min = '0'
    volumeSlider.max = '100'
    volumeSlider.step = '1'
    volumeSlider.value = String(Math.round(video.volume * 100))
    volumeSlider.style.cssText = 'width:56px;height:20px;margin:0;cursor:pointer;accent-color:#7aa2f7'
    volumeSlider.setAttribute('aria-label', 'Background volume')
    volumeSlider.title = 'Background volume'
    volumeSlider.addEventListener('input', () => {
      video.volume = Number(volumeSlider.value) / 100
      localStorage.setItem(VOLUME_KEY, volumeSlider.value)
    })

    // --- Progress / seek row: draggable scrubber + current/total time. ---
    progressRow = document.createElement('div')
    progressRow.style.cssText = 'display:flex;align-items:center;gap:6px'
    const progressSlider = document.createElement('input')
    progressSlider.type = 'range'
    progressSlider.min = '0'
    progressSlider.max = '100'
    progressSlider.step = '0.1'
    progressSlider.value = '0'
    progressSlider.style.cssText = 'flex:1;min-width:120px;height:16px;margin:0;cursor:pointer;accent-color:#7aa2f7'
    progressSlider.setAttribute('aria-label', 'Background video progress (drag to seek)')
    progressSlider.title = 'Background video progress: drag to seek'
    const timeLabel = document.createElement('span')
    timeLabel.style.cssText = 'min-width:66px;font-size:10px;line-height:1;color:#9fb2cc;text-align:right;user-select:none;font-variant-numeric:tabular-nums'

    let seeking = false
    const formatTime = (s: number): string => {
      const clamped = Number.isFinite(s) && s > 0 ? s : 0
      const total = Math.floor(clamped)
      const m = Math.floor(total / 60)
      const sec = total % 60
      return `${m}:${String(sec).padStart(2, '0')}`
    }
    const duration = (): number => (Number.isFinite(video.duration) ? video.duration : 0)
    const paintProgress = (): void => {
      const d = duration()
      if (!seeking) {
        progressSlider.value = d > 0 ? String((video.currentTime / d) * 100) : '0'
      }
      const shown = seeking && d > 0 ? (Number(progressSlider.value) / 100) * d : video.currentTime
      timeLabel.textContent = `${formatTime(shown)} / ${formatTime(d)}`
    }
    const onTimeUpdate = (): void => { if (!seeking) paintProgress() }
    video.addEventListener('timeupdate', onTimeUpdate)
    video.addEventListener('loadedmetadata', paintProgress)
    video.addEventListener('durationchange', paintProgress)
    progressSlider.addEventListener('input', () => {
      const d = duration()
      if (d <= 0) return
      seeking = true
      video.currentTime = (Number(progressSlider.value) / 100) * d
      paintProgress()
    })
    progressSlider.addEventListener('change', () => {
      seeking = false
      paintProgress()
    })
    paintProgress()
    progressRow.append(progressSlider, timeLabel)
    progressRow.style.display = videoEnabled ? '' : 'none'

    // Layout: row 1 = [video restore] [play/stop] [occlusion + %] [mute]
    // [volume]; row 2 = progress scrubber + time.
    row1.append(videoButton, playButton, occSlider, occLabel, toggle, volumeSlider)
    control.append(row1, progressRow)
    document.body.append(control)
    paintVideo()
    paintPlay()
    paintMute()
  }

  ctx.effect(() => () => {
    container.remove()
    control?.remove()
    styleTag.remove()
    delete body.dataset.dshVideoBg
    document.removeEventListener('visibilitychange', onVisibility)
    themeObserver.disconnect()
    video.pause()
  }, 'dsh-video-bg: backdrop')
}
