/**
 * dsh-video-bg host half: serves the packaged backdrop video over a
 * same-origin HTTP route. The browser half (`./client`) plays it as a fixed
 * animated backdrop layer behind the dsh web GUI.
 *
 * The route is read-only, serves only the fixed packaged asset (never any
 * path input), and rejects cross-site requests so a malicious webpage cannot
 * abuse the localhost endpoint. Range requests (bytes=...) are honored so the
 * browser can seek the video; HEAD is answered without a body.
 * @module dsh-video-bg
 */

import { readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'

/** Stable cordis plugin name (matches cordis.patch.yml row id). */
export const name = 'video-bg'

/** Services required before the video route can mount. */
export const inject = ['webServer']

/** Browser-facing URL of the animated backdrop video. */
export const VIDEO_ROUTE = '/api/video-bg/video.mp4'

/** The packaged video asset, resolved from this module's own location. */
const VIDEO_FILE = fileURLToPath(new URL('../assets/background.mp4', import.meta.url))

/** MIME type used for both 200 and 206 responses. */
const VIDEO_TYPE = 'video/mp4'

/** Reject cross-site fetches (mirror of the dsh-web-ui skin-center fence). */
function isSameOriginRequest(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string' && site === 'cross-site') return false
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin !== '' && origin !== 'null') {
    const host = req.headers.host
    if (typeof host !== 'string' || host === '') return false
    try {
      if (new URL(origin).host !== host) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * Parse one `bytes=` range from a Range header against a known size.
 * Supports `bytes=start-end`, `bytes=start-`, and suffix `bytes=-n` forms.
 * @param range - the raw Range header value.
 * @param size - total resource size in bytes.
 * @returns the inclusive byte range, or null when unsatisfiable.
 */
function parseRange(range: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
  if (match === null) return null
  const [, rawStart, rawEnd] = match
  if (rawStart === '' && rawEnd === '') return null
  let start: number
  let end: number
  if (rawStart === '') {
    // Suffix range: the last N bytes.
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(rawStart)
    if (!Number.isFinite(start)) return null
    end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1)
  }
  if (start < 0 || start >= size || start > end) return null
  return { start, end }
}

/**
 * Register the video route. A missing asset only logs — the GUI keeps
 * booting (the browser half falls back to the stock look).
 * @param ctx - cordis context.
 */
export function apply(ctx: Context): void {
  if (!statSync(VIDEO_FILE, { throwIfNoEntry: false })) {
    console.warn(`[video-bg] backdrop video asset missing: ${VIDEO_FILE}`)
    return
  }
  try {
    ctx.effect(() => {
      const disposers: Array<() => void> = []
      try {
        disposers.push(ctx.webServer.register({
          kind: 'exact',
          path: VIDEO_ROUTE,
          handler: (req: IncomingMessage, res: ServerResponse): void => {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
              res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
              res.end('method-not-allowed')
              return
            }
            if (!isSameOriginRequest(req)) {
              res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
              res.end('cross-site-request-rejected')
              return
            }
            try {
              const data = readFileSync(VIDEO_FILE)
              const size = data.length
              const rangeHeader = req.headers.range
              if (typeof rangeHeader === 'string' && rangeHeader !== '') {
                const range = parseRange(rangeHeader, size)
                if (range === null) {
                  res.writeHead(416, { 'content-range': `bytes */${size}` })
                  res.end()
                  return
                }
                const chunk = data.subarray(range.start, range.end + 1)
                res.writeHead(206, {
                  'content-type': VIDEO_TYPE,
                  'content-length': String(chunk.length),
                  'content-range': `bytes ${range.start}-${range.end}/${size}`,
                  'accept-ranges': 'bytes',
                  'cache-control': 'public, max-age=86400',
                })
                res.end(req.method === 'HEAD' ? undefined : chunk)
              } else {
                res.writeHead(200, {
                  'content-type': VIDEO_TYPE,
                  'content-length': String(size),
                  'accept-ranges': 'bytes',
                  'cache-control': 'public, max-age=86400',
                })
                res.end(req.method === 'HEAD' ? undefined : data)
              }
            } catch (error) {
              res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
              res.end(error instanceof Error ? error.message : String(error))
            }
          },
        }))
      } catch (error) {
        for (const dispose of disposers) dispose()
        throw error
      }
      return () => { for (const dispose of disposers) dispose() }
    }, 'dsh-video-bg: video route')
  } catch (error) {
    console.error('[dsh-video-bg] video route registration failed:', error)
  }
}
