import { Readable } from 'node:stream'
import net from 'node:net'
import { Innertube, Platform } from 'youtubei.js'

Platform.shim.eval = async (data, env) => {
  const properties = []
  if (env.n) properties.push(`n: exportedVars.nFunction("${env.n}")`)
  if (env.sig) properties.push(`sig: exportedVars.sigFunction("${env.sig}")`)
  const code = `${data.output}\nreturn { ${properties.join(', ')} }`
  return new Function(code)()
}

const STREAM_CACHE_TTL_MS = 2 * 60 * 60 * 1000
const MAX_PLAYLIST_ITEMS = 150
const YT_CHUNK_SIZE = 512 * 1024
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

let innertubePromise = null
const streamCache = new Map()

async function getInnertube() {
  if (!innertubePromise) {
    innertubePromise = Innertube.create().catch((err) => {
      innertubePromise = null
      throw err
    })
  }
  return innertubePromise
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number)
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true
    if (parts[0] === 169 && parts[1] === 254) return true
    if (parts[0] === 192 && parts[1] === 168) return true
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
    return false
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase()
    if (lower === '::1' || lower === '::') return true
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true
    if (lower.startsWith('::ffff:')) return isPrivateIp(lower.slice(7))
  }
  return false
}

function validatePublicUrl(rawUrl) {
  let normalized = rawUrl.trim()
  if (normalized && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized) && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(normalized)) {
    normalized = `https://${normalized}`
  }
  let parsed
  try {
    parsed = new URL(normalized)
  } catch {
    throw new Error('Lien invalide. Veuillez fournir une URL complète (https://...).')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Seuls les liens HTTP et HTTPS sont supportés.')
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    isPrivateIp(hostname)
  ) {
    throw new Error('Les adresses locales ou privées ne sont pas autorisées.')
  }
  return parsed
}

async function safePublicFetch(initialUrl, options = {}, maxRedirects = 5) {
  let currentUrl = validatePublicUrl(initialUrl).toString()
  for (let i = 0; i <= maxRedirects; i++) {
    const res = await fetch(currentUrl, { ...options, redirect: 'manual' })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) return res
      const nextUrl = new URL(location, currentUrl).toString()
      currentUrl = validatePublicUrl(nextUrl).toString()
      continue
    }
    return res
  }
  throw new Error('Trop de redirections pour ce lien.')
}

function formatSeconds(sec) {
  if (!sec || !Number.isFinite(sec)) return ''
  const total = Math.floor(sec)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

function extractText(val) {
  if (!val) return ''
  if (typeof val === 'string') return val
  if (typeof val.text === 'string') return val.text
  if (Array.isArray(val.runs)) return val.runs.map((r) => r.text || '').join('')
  return ''
}

function mapYoutubeMusicItem(item, sourceType) {
  if (!item) return null
  const id = item.id || item.video_id
  if (!id) return null

  const title =
    extractText(item.title) ||
    extractText(item.flex_columns?.[0]?.title) ||
    'Piste sans titre'

  let artist = ''
  if (Array.isArray(item.artists) && item.artists.length > 0) {
    artist = item.artists.map((a) => a.name).filter(Boolean).join(', ')
  } else if (item.author?.name) {
    artist = item.author.name
  } else if (item.flex_columns?.[1]?.title) {
    artist = extractText(item.flex_columns[1].title)
  }

  const durationText =
    item.duration?.text ||
    (item.duration?.seconds ? formatSeconds(item.duration.seconds) : '')

  return {
    name: artist ? `${title} — ${artist}` : title,
    title,
    artist,
    durationText,
    sourceType,
    url: `/api/audio/youtube?id=${encodeURIComponent(id)}`,
    externalUrl: `https://music.youtube.com/watch?v=${id}`,
  }
}

function mapYoutubeVideoItem(item, sourceType) {
  if (!item) return null
  const id = item.id || item.content_id || item.video_id
  if (!id) return null

  const title =
    extractText(item.title) ||
    extractText(item.metadata?.title) ||
    'Vidéo sans titre'

  const artist =
    item.author?.name ||
    extractText(item.metadata?.metadata?.metadata_rows?.[0]?.metadata_parts?.[0]?.text) ||
    ''

  const durationText =
    item.duration?.text ||
    (item.duration?.seconds ? formatSeconds(item.duration.seconds) : '') ||
    extractText(item.thumbnail_overlays?.[0]?.text)

  return {
    name: artist && !title.toLowerCase().includes(artist.toLowerCase()) ? `${title} — ${artist}` : title,
    title,
    artist,
    durationText,
    sourceType,
    url: `/api/audio/youtube?id=${encodeURIComponent(id)}`,
    externalUrl: `https://www.youtube.com/watch?v=${id}`,
  }
}

async function resolveYouTubeUrl(parsedUrl) {
  const yt = await getInnertube()
  const host = parsedUrl.hostname.toLowerCase()
  const isMusicHost = host.includes('music.youtube.')
  const sourceType = isMusicHost ? 'ytmusic' : 'youtube'

  let videoId = parsedUrl.searchParams.get('v')
  const listId = parsedUrl.searchParams.get('list')

  if (host === 'youtu.be') {
    videoId = parsedUrl.pathname.split('/').filter(Boolean)[0] || videoId
  } else if (parsedUrl.pathname.startsWith('/shorts/') || parsedUrl.pathname.startsWith('/live/')) {
    videoId = parsedUrl.pathname.split('/').filter(Boolean)[1] || videoId
  }

  let browseId = null
  if (parsedUrl.pathname.startsWith('/browse/')) {
    browseId = parsedUrl.pathname.split('/')[2] || null
  }

  // 1. YouTube Music Album (MPREb_...)
  if (browseId && browseId.startsWith('MPREb_')) {
    const album = await yt.music.getAlbum(browseId)
    const tracks = (album.contents || [])
      .map((item) => mapYoutubeMusicItem(item, sourceType))
      .filter(Boolean)
      .slice(0, MAX_PLAYLIST_ITEMS)

    if (tracks.length === 0) {
      throw new Error('Aucune piste lisible trouvée dans cet album YouTube Music.')
    }
    return {
      playlistTitle: extractText(album.header?.title) || 'Album YouTube Music',
      sourceType,
      tracks,
    }
  }

  const effectiveListId =
    listId ||
    (browseId && browseId.startsWith('VL') ? browseId.slice(2) : browseId)

  // 2. Radio / Mix playlists (RD...) -> use getUpNext with seed videoId
  if (effectiveListId && effectiveListId.startsWith('RD')) {
    if (videoId) {
      const upNext = await yt.music.getUpNext(videoId)
      const tracks = (upNext.contents || [])
        .map((item) => mapYoutubeMusicItem(item, sourceType))
        .filter(Boolean)
        .slice(0, MAX_PLAYLIST_ITEMS)
      if (tracks.length > 0) {
        return {
          playlistTitle: extractText(upNext.title) || 'Mix YouTube Music',
          sourceType,
          tracks,
        }
      }
    }
  }

  // 3. Standard YouTube / YouTube Music playlist
  if (effectiveListId && !effectiveListId.startsWith('RD')) {
    let tracks = []
    let playlistTitle = ''

    try {
      let mpl = await yt.music.getPlaylist(effectiveListId)
      playlistTitle = extractText(mpl.header?.title)
      const items = mpl.contents || mpl.items || []
      tracks.push(...items.map((item) => mapYoutubeMusicItem(item, sourceType)).filter(Boolean))

      let pages = 0
      while (mpl.has_continuation && tracks.length < MAX_PLAYLIST_ITEMS && pages < 3) {
        pages++
        mpl = await mpl.getContinuation()
        const nextItems = mpl.contents || mpl.items || []
        tracks.push(...nextItems.map((item) => mapYoutubeMusicItem(item, sourceType)).filter(Boolean))
      }
    } catch {
      // Fallback to standard YouTube playlist parser
    }

    if (tracks.length === 0) {
      let pl = await yt.getPlaylist(effectiveListId)
      playlistTitle = extractText(pl.info?.title)
      tracks.push(...(pl.items || []).map((item) => mapYoutubeVideoItem(item, sourceType)).filter(Boolean))

      let pages = 0
      while (pl.has_continuation && tracks.length < MAX_PLAYLIST_ITEMS && pages < 2) {
        pages++
        pl = await pl.getContinuation()
        tracks.push(...(pl.items || []).map((item) => mapYoutubeVideoItem(item, sourceType)).filter(Boolean))
      }
    }

    // Deduplicate by video url while preserving order
    const seen = new Set()
    tracks = tracks.filter((t) => {
      if (seen.has(t.url)) return false
      seen.add(t.url)
      return true
    }).slice(0, MAX_PLAYLIST_ITEMS)

    if (tracks.length > 0) {
      return {
        playlistTitle: playlistTitle || 'Playlist YouTube',
        sourceType,
        tracks,
      }
    }
  }

  // 4. Single video / track fallback
  if (videoId) {
    const info = await yt.getBasicInfo(videoId, { client: 'IOS' })
    const title = info.basic_info?.title || 'Piste YouTube'
    const artist = info.basic_info?.author || ''
    const durationText = formatSeconds(info.basic_info?.duration)
    return {
      playlistTitle: title,
      sourceType,
      tracks: [
        {
          name: artist && !title.toLowerCase().includes(artist.toLowerCase()) ? `${title} — ${artist}` : title,
          title,
          artist,
          durationText,
          sourceType,
          url: `/api/audio/youtube?id=${encodeURIComponent(videoId)}`,
          externalUrl: `https://music.youtube.com/watch?v=${videoId}`,
        },
      ],
    }
  }

  throw new Error('Impossible de trouver une playlist ou une piste valide dans ce lien YouTube.')
}

async function resolveAudiusUrl(parsedUrl) {
  const apiUrl = `https://api.audius.co/v1/resolve?url=${encodeURIComponent(parsedUrl.toString())}&app_name=audio3d`
  const res = await fetch(apiUrl, { headers: { 'User-Agent': USER_AGENT } })
  if (!res.ok) {
    throw new Error(`Audius a répondu avec une erreur (${res.status}).`)
  }
  const json = await res.json()
  const data = Array.isArray(json.data) ? json.data[0] : json.data
  if (!data) {
    throw new Error('Contenu Audius introuvable ou privé.')
  }

  const mapAudiusTrack = (t) => {
    const title = t.title || 'Piste Audius'
    const artist = t.user?.name || ''
    const streamUrl = `https://api.audius.co/v1/tracks/${t.id}/stream?app_name=audio3d`
    return {
      name: artist ? `${title} — ${artist}` : title,
      title,
      artist,
      durationText: formatSeconds(t.duration),
      sourceType: 'audius',
      url: `/api/audio/proxy?url=${encodeURIComponent(streamUrl)}`,
      externalUrl: t.permalink ? `https://audius.co${t.permalink}` : parsedUrl.toString(),
    }
  }

  if (Array.isArray(data.tracks) && data.tracks.length > 0) {
    return {
      playlistTitle: data.playlist_name || 'Playlist Audius',
      sourceType: 'audius',
      tracks: data.tracks.slice(0, MAX_PLAYLIST_ITEMS).map(mapAudiusTrack),
    }
  }

  if (data.id && data.title) {
    return {
      playlistTitle: data.title,
      sourceType: 'audius',
      tracks: [mapAudiusTrack(data)],
    }
  }

  throw new Error('Aucune piste trouvée sur ce lien Audius.')
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

async function resolveBandcampUrl(parsedUrl) {
  const res = await safePublicFetch(parsedUrl.toString(), { headers: { 'User-Agent': USER_AGENT } })
  if (!res.ok) {
    throw new Error(`Bandcamp a répondu avec une erreur (${res.status}).`)
  }
  const html = await res.text()
  const match = html.match(/data-tralbum="([^"]+)"/)
  if (!match) {
    throw new Error('Impossible de lire cet album ou morceau Bandcamp.')
  }
  const tralbum = JSON.parse(decodeHtmlEntities(match[1]))
  const artist = tralbum.artist || ''
  const albumTitle = tralbum.current?.title || 'Album Bandcamp'
  const tracks = (tralbum.trackinfo || [])
    .filter((t) => t.file && t.file['mp3-128'])
    .slice(0, MAX_PLAYLIST_ITEMS)
    .map((t) => {
      const title = t.title || 'Piste Bandcamp'
      const rawAudioUrl = t.file['mp3-128'].startsWith('//')
        ? `https:${t.file['mp3-128']}`
        : t.file['mp3-128']
      return {
        name: artist ? `${title} — ${artist}` : title,
        title,
        artist,
        durationText: formatSeconds(t.duration),
        sourceType: 'bandcamp',
        url: `/api/audio/proxy?url=${encodeURIComponent(rawAudioUrl)}`,
        externalUrl: parsedUrl.toString(),
      }
    })

  if (tracks.length === 0) {
    throw new Error('Aucune piste audio publique disponible sur ce lien Bandcamp.')
  }
  return {
    playlistTitle: albumTitle,
    sourceType: 'bandcamp',
    tracks,
  }
}

function parseM3uPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const tracks = []
  let pendingTitle = ''

  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      const commaIdx = line.indexOf(',')
      pendingTitle = commaIdx !== -1 ? line.slice(commaIdx + 1).trim() : ''
    } else if (!line.startsWith('#')) {
      try {
        const resolved = new URL(line, baseUrl).toString()
        const lowerPath = new URL(resolved).pathname.toLowerCase()
        if (lowerPath.endsWith('.ts') || lowerPath.endsWith('.m4s')) {
          pendingTitle = ''
          continue
        }
        const fallbackName = decodeURIComponent(lowerPath.split('/').pop() || 'Flux audio').replace(/\.[^.]+$/, '')
        const title = pendingTitle || fallbackName || 'Flux audio'
        tracks.push({
          name: title,
          title,
          artist: '',
          durationText: '',
          sourceType: 'm3u',
          url: `/api/audio/proxy?url=${encodeURIComponent(resolved)}`,
          externalUrl: resolved,
        })
      } catch {
        // Ignore malformed entry
      }
      pendingTitle = ''
      if (tracks.length >= MAX_PLAYLIST_ITEMS) break
    }
  }
  return tracks
}

function parsePlsPlaylist(text, baseUrl) {
  const files = new Map()
  const titles = new Map()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    const fileMatch = line.match(/^File(\d+)=(.+)$/i)
    if (fileMatch) files.set(fileMatch[1], fileMatch[2].trim())
    const titleMatch = line.match(/^Title(\d+)=(.+)$/i)
    if (titleMatch) titles.set(titleMatch[1], titleMatch[2].trim())
  }

  const tracks = []
  for (const [idx, rawHref] of files.entries()) {
    try {
      const resolved = new URL(rawHref, baseUrl).toString()
      const title = titles.get(idx) || `Piste ${idx}`
      tracks.push({
        name: title,
        title,
        artist: '',
        durationText: '',
        sourceType: 'm3u',
        url: `/api/audio/proxy?url=${encodeURIComponent(resolved)}`,
        externalUrl: resolved,
      })
    } catch {
      // Ignore invalid URL
    }
    if (tracks.length >= MAX_PLAYLIST_ITEMS) break
  }
  return tracks
}

async function resolveGenericOrPlaylistUrl(parsedUrl) {
  const urlStr = parsedUrl.toString()
  const lowerPath = parsedUrl.pathname.toLowerCase()
  const isPlaylistExt = lowerPath.endsWith('.m3u') || lowerPath.endsWith('.m3u8') || lowerPath.endsWith('.pls')
  const isAudioExt = /\.(mp3|wav|ogg|flac|aac|m4a|opus|weba|webm)$/.test(lowerPath)

  if (isAudioExt) {
    const name = decodeURIComponent(parsedUrl.pathname.split('/').pop() || 'Flux audio').replace(/\.[^.]+$/, '')
    return {
      playlistTitle: name,
      sourceType: 'url',
      tracks: [
        {
          name,
          title: name,
          artist: parsedUrl.hostname,
          durationText: '',
          sourceType: 'url',
          url: `/api/audio/proxy?url=${encodeURIComponent(urlStr)}`,
          externalUrl: urlStr,
        },
      ],
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 12000)
  let res
  try {
    res = await safePublicFetch(urlStr, { headers: { 'User-Agent': USER_AGENT }, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    throw new Error(`Impossible d'accéder au lien (${res.status}).`)
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase()

  if (contentType.startsWith('audio/') || contentType.includes('application/ogg')) {
    const name = decodeURIComponent(parsedUrl.pathname.split('/').pop() || parsedUrl.hostname).replace(/\.[^.]+$/, '')
    return {
      playlistTitle: name,
      sourceType: 'url',
      tracks: [
        {
          name,
          title: name,
          artist: parsedUrl.hostname,
          durationText: '',
          sourceType: 'url',
          url: `/api/audio/proxy?url=${encodeURIComponent(urlStr)}`,
          externalUrl: urlStr,
        },
      ],
    }
  }

  if (
    isPlaylistExt ||
    contentType.includes('mpegurl') ||
    contentType.includes('scpls') ||
    contentType.includes('text/plain')
  ) {
    const text = await res.text()
    const tracks = lowerPath.endsWith('.pls') || text.includes('[playlist]')
      ? parsePlsPlaylist(text, urlStr)
      : parseM3uPlaylist(text, urlStr)

    if (tracks.length === 0) {
      throw new Error('Aucune piste audio directe trouvée dans cette playlist M3U/PLS.')
    }
    return {
      playlistTitle: parsedUrl.pathname.split('/').pop() || 'Playlist M3U',
      sourceType: 'm3u',
      tracks,
    }
  }

  throw new Error(
    'Lien non supporté. Essayez un lien YouTube Music, YouTube, Audius, Bandcamp, M3U/PLS ou un fichier audio direct.'
  )
}

async function resolvePlaylistUrl(rawUrl) {
  const parsed = validatePublicUrl(rawUrl)
  const host = parsed.hostname.toLowerCase()

  if (
    host === 'youtu.be' ||
    host === 'youtube.com' ||
    host.endsWith('.youtube.com')
  ) {
    return resolveYouTubeUrl(parsed)
  }

  if (host === 'audius.co' || host.endsWith('.audius.co')) {
    return resolveAudiusUrl(parsed)
  }

  if (host === 'bandcamp.com' || host.endsWith('.bandcamp.com')) {
    return resolveBandcampUrl(parsed)
  }

  return resolveGenericOrPlaylistUrl(parsed)
}

async function resolveYouTubeStreamInfo(videoId, forceRefresh = false) {
  const cached = streamCache.get(videoId)
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached
  }

  const yt = await getInnertube()
  let lastError = null

  // 1. Prefer YTMUSIC progressive format (itag 18): supports full-track Range streaming without 1MB 403 cutoff
  try {
    const info = await yt.getBasicInfo(videoId, { client: 'YTMUSIC' })
    const progFormats = info.streaming_data?.formats || []
    const prog = progFormats.find((f) => f.has_audio) || progFormats[0]
    if (prog) {
      const streamUrl = await prog.decipher(yt.session.player)
      if (streamUrl) {
        const entry = {
          streamUrl,
          mimeType: prog.mime_type?.split(';')[0] || 'video/mp4',
          contentLength: Number(prog.content_length) || null,
          isChunkedFallback: false,
          expiresAt: Date.now() + STREAM_CACHE_TTL_MS,
        }
        streamCache.set(videoId, entry)
        return entry
      }
    }
  } catch (err) {
    lastError = err
  }

  // 2. Fallback to adaptive audio formats across clients
  for (const client of ['YTMUSIC', 'IOS', 'ANDROID_VR', 'WEB']) {
    try {
      const info = await yt.getBasicInfo(videoId, { client })
      const format = info.chooseFormat({ type: 'audio', quality: 'best' })
      if (!format) continue
      const streamUrl = await format.decipher(yt.session.player)
      if (!streamUrl) continue

      const entry = {
        streamUrl,
        mimeType: format.mime_type?.split(';')[0] || 'audio/mp4',
        contentLength: Number(format.content_length) || null,
        isChunkedFallback: true,
        expiresAt: Date.now() + STREAM_CACHE_TTL_MS,
      }
      streamCache.set(videoId, entry)
      return entry
    } catch (err) {
      lastError = err
    }
  }

  throw lastError || new Error('Flux audio YouTube indisponible pour cette piste.')
}

function parseRangeHeader(rangeHeader, totalLength) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null
  const spec = rangeHeader.slice(6).split(',')[0].trim()
  const [startStr, endStr] = spec.split('-')
  if (startStr === '' && endStr !== '') {
    const suffix = Number(endStr)
    if (!Number.isFinite(suffix) || suffix <= 0 || !totalLength) return null
    return { start: Math.max(0, totalLength - suffix), end: totalLength - 1 }
  }
  const start = Number(startStr)
  if (!Number.isFinite(start) || start < 0) return null
  const end = endStr ? Number(endStr) : null
  if (end !== null && (!Number.isFinite(end) || end < start)) return null
  return { start, end }
}

function parseTotalFromContentRange(contentRange) {
  if (!contentRange) return null
  const slashIdx = contentRange.lastIndexOf('/')
  if (slashIdx === -1) return null
  const total = Number(contentRange.slice(slashIdx + 1))
  return Number.isFinite(total) ? total : null
}

async function fetchYouTubeChunk(videoId, start, end, signal) {
  let info = await resolveYouTubeStreamInfo(videoId, false)
  const makeRequest = (targetInfo) => {
    const maxEnd = targetInfo.contentLength ? Math.min(end, targetInfo.contentLength - 1) : end
    return fetch(targetInfo.streamUrl, {
      headers: { Range: `bytes=${start}-${maxEnd}` },
      signal,
    })
  }

  let upstream = await makeRequest(info)
  if (upstream.status === 403) {
    upstream.body?.cancel()
    info = await resolveYouTubeStreamInfo(videoId, true)
    upstream = await makeRequest(info)
  }
  return { upstream, info }
}

async function handleYouTubeAudioRequest(req, res, videoId) {
  let info = await resolveYouTubeStreamInfo(videoId, false)

  if (!info.isChunkedFallback) {
    let result = await pipeUpstreamAudio(req, res, info.streamUrl, info.mimeType, false)
    if (!result.ok && result.status === 403) {
      info = await resolveYouTubeStreamInfo(videoId, true)
      result = await pipeUpstreamAudio(req, res, info.streamUrl, info.mimeType, false)
    }
    if (!result.ok && !res.headersSent) {
      sendJson(res, 502, { error: `Flux YouTube inaccessible (${result.status}).` })
    }
    return
  }

  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) controller.abort()
  })

  if (req.method === 'HEAD') {
    if (!info.contentLength) {
      const probe = await fetchYouTubeChunk(videoId, 0, 0, controller.signal)
      const total = parseTotalFromContentRange(probe.upstream.headers.get('content-range'))
      probe.upstream.body?.cancel()
      if (total) info.contentLength = total
    }
    const headHeaders = {
      'Content-Type': info.mimeType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    }
    if (info.contentLength) headHeaders['Content-Length'] = String(info.contentLength)
    res.writeHead(200, headHeaders)
    res.end()
    return
  }

  const parsedRange = parseRangeHeader(req.headers.range, info.contentLength)

  if (parsedRange) {
    const { start, end: reqEnd } = parsedRange
    if (info.contentLength && start >= info.contentLength) {
      res.writeHead(416, { 'Content-Range': `bytes */${info.contentLength}` })
      res.end()
      return
    }
    const cappedEnd = Math.min(reqEnd ?? start + YT_CHUNK_SIZE - 1, start + YT_CHUNK_SIZE - 1)
    const { upstream, info: activeInfo } = await fetchYouTubeChunk(videoId, start, cappedEnd, controller.signal)

    if (!upstream.ok && upstream.status !== 206) {
      upstream.body?.cancel()
      if (!res.headersSent) {
        sendJson(res, 502, { error: `Flux YouTube inaccessible (${upstream.status}).` })
      }
      return
    }

    const total = parseTotalFromContentRange(upstream.headers.get('content-range')) || activeInfo.contentLength
    if (total && !activeInfo.contentLength) activeInfo.contentLength = total

    const resHeaders = {
      'Content-Type': upstream.headers.get('content-type') || activeInfo.mimeType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    }
    const contentLength = upstream.headers.get('content-length')
    if (contentLength) resHeaders['Content-Length'] = contentLength
    const contentRange = upstream.headers.get('content-range')
    if (contentRange) resHeaders['Content-Range'] = contentRange

    res.writeHead(upstream.status, resHeaders)
    if (!upstream.body) {
      res.end()
      return
    }
    const nodeStream = Readable.fromWeb(upstream.body)
    nodeStream.on('error', () => {
      if (!res.destroyed) res.destroy()
    })
    nodeStream.pipe(res)
    return
  }

  // No Range header: stream bounded chunks sequentially inside a single 200 OK response
  let offset = 0
  let totalLength = info.contentLength
  let headersSent = false

  while (!controller.signal.aborted) {
    const chunkEnd = totalLength
      ? Math.min(offset + YT_CHUNK_SIZE - 1, totalLength - 1)
      : offset + YT_CHUNK_SIZE - 1
    if (totalLength && offset >= totalLength) break

    const { upstream, info: activeInfo } = await fetchYouTubeChunk(videoId, offset, chunkEnd, controller.signal)
    if (!upstream.ok && upstream.status !== 206) {
      upstream.body?.cancel()
      if (!headersSent && !res.headersSent) {
        sendJson(res, 502, { error: `Flux YouTube inaccessible (${upstream.status}).` })
      } else if (!res.destroyed) {
        res.destroy()
      }
      return
    }

    const parsedTotal = parseTotalFromContentRange(upstream.headers.get('content-range'))
    if (parsedTotal) {
      totalLength = parsedTotal
      activeInfo.contentLength = parsedTotal
    }

    if (!headersSent) {
      const resHeaders = {
        'Content-Type': upstream.headers.get('content-type') || activeInfo.mimeType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      }
      if (totalLength) resHeaders['Content-Length'] = String(totalLength)
      res.writeHead(200, resHeaders)
      headersSent = true
    }

    if (!upstream.body) break
    const reader = upstream.body.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      offset += value.byteLength
      if (!res.write(value)) {
        await new Promise((resolve) => res.once('drain', resolve))
      }
    }

    if (!totalLength || offset >= totalLength) break
  }

  if (headersSent && !res.writableEnded) {
    res.end()
  }
}

async function pipeUpstreamAudio(req, res, targetUrl, fallbackMime = 'audio/mpeg', enforcePublic = false) {
  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) controller.abort()
  })

  const headers = { 'User-Agent': USER_AGENT }
  if (req.headers.range) {
    headers.Range = req.headers.range
  }

  const fetchOpts = {
    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
    headers,
    signal: controller.signal,
  }
  const upstream = enforcePublic
    ? await safePublicFetch(targetUrl, fetchOpts)
    : await fetch(targetUrl, fetchOpts)
  if (!upstream.ok && upstream.status !== 206) {
    return { ok: false, status: upstream.status }
  }

  const resHeaders = {
    'Content-Type': upstream.headers.get('content-type') || fallbackMime,
    'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
    'Cache-Control': 'no-store',
  }
  const contentLength = upstream.headers.get('content-length')
  if (contentLength) resHeaders['Content-Length'] = contentLength
  const contentRange = upstream.headers.get('content-range')
  if (contentRange) resHeaders['Content-Range'] = contentRange

  res.writeHead(upstream.status, resHeaders)

  if (!upstream.body) {
    res.end()
    return { ok: true }
  }

  const nodeStream = Readable.fromWeb(upstream.body)
  nodeStream.on('error', () => {
    if (!res.destroyed) res.destroy()
  })
  nodeStream.pipe(res)
  return { ok: true }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 64 * 1024) {
        reject(new Error('Requête trop volumineuse.'))
        req.destroy()
      }
    })
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {})
      } catch {
        reject(new Error('Corps JSON invalide.'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

function attachMiddleware(middlewares) {
  middlewares.use(async (req, res, next) => {
    const reqUrl = new URL(req.url || '/', 'http://localhost')

    if (reqUrl.pathname === '/api/playlist/resolve' && req.method === 'POST') {
      try {
        const { url } = await readJsonBody(req)
        if (!url || typeof url !== 'string') {
          return sendJson(res, 400, { error: 'Veuillez coller un lien valide.' })
        }
        const result = await resolvePlaylistUrl(url)
        return sendJson(res, 200, result)
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || 'Erreur lors de la lecture du lien.' })
      }
    }

    if (reqUrl.pathname === '/api/audio/youtube' && (req.method === 'GET' || req.method === 'HEAD')) {
      const videoId = reqUrl.searchParams.get('id')
      if (!videoId || !/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
        return sendJson(res, 400, { error: 'Identifiant vidéo invalide.' })
      }

      try {
        await handleYouTubeAudioRequest(req, res, videoId)
        return
      } catch (err) {
        if (err?.name === 'AbortError') return
        if (!res.headersSent) {
          return sendJson(res, 502, { error: err?.message || 'Erreur de streaming YouTube.' })
        }
        return
      }
    }

    if (reqUrl.pathname === '/api/audio/proxy' && (req.method === 'GET' || req.method === 'HEAD')) {
      const target = reqUrl.searchParams.get('url')
      if (!target) {
        return sendJson(res, 400, { error: 'Paramètre url manquant.' })
      }
      try {
        const parsed = validatePublicUrl(target)
        const result = await pipeUpstreamAudio(req, res, parsed.toString(), 'audio/mpeg', true)
        if (!result.ok && !res.headersSent) {
          return sendJson(res, 502, { error: `Flux distant inaccessible (${result.status}).` })
        }
        return
      } catch (err) {
        if (err?.name === 'AbortError') return
        if (!res.headersSent) {
          return sendJson(res, 400, { error: err?.message || 'Erreur de proxy audio.' })
        }
        return
      }
    }

    next()
  })
}

export function playlistApiPlugin() {
  return {
    name: 'audio3d-playlist-api',
    configureServer(server) {
      attachMiddleware(server.middlewares)
    },
    configurePreviewServer(server) {
      attachMiddleware(server.middlewares)
    },
  }
}
