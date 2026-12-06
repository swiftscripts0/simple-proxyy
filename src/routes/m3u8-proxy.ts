import { setResponseHeaders } from 'h3';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:93.0) Gecko/20100101 Firefox/93.0';

// Check if caching is enabled via environment variable (disabled by default)
const isCacheDisabled = () => process.env.ENABLE_CACHE !== 'true';

function parseURL(req_url: string, baseUrl?: string) {
  if (baseUrl) {
    try {
      return new URL(req_url, baseUrl).href;
    } catch (error) {
      return null;
    }
  }

  const match = req_url.match(/^(?:(https?:)?\/\/)?(([^\/?]+?)(?::(\d{0,5})(?=[\/?]|$))?)([\/?][\S\s]*|$)/i);

  if (!match) {
    return null;
  }

  if (!match[1]) {
    if (/^https?:/i.test(req_url)) {
      return null;
    }

    // Scheme is omitted
    if (req_url.lastIndexOf("//", 0) === -1) {
      // "//" is omitted
      req_url = "//" + req_url;
    }
    req_url = (match[4] === "443" ? "https:" : "http:") + req_url;
  }

  try {
    const parsed = new URL(req_url);
    if (!parsed.hostname) {
      // "http://:1/" and "http:/notenoughslashes" could end up here
      return null;
    }
    return parsed.href;
  } catch (error) {
    return null;
  }
}

interface CacheEntry {
  data: Uint8Array;
  headers: Record<string, string>;
  timestamp: number;
}

const CACHE_MAX_SIZE = 2000;
const CACHE_EXPIRY_MS = 2 * 60 * 60 * 1000;
const segmentCache: Map<string, CacheEntry> = new Map();

function cleanupCache() {
  const now = Date.now();
  let expiredCount = 0;

  for (const [url, entry] of segmentCache.entries()) {
    if (now - entry.timestamp > CACHE_EXPIRY_MS) {
      segmentCache.delete(url);
      expiredCount++;
    }
  }

  if (segmentCache.size > CACHE_MAX_SIZE) {
    const entries = Array.from(segmentCache.entries())
      .sort((a, b) => a[1].timestamp - b[1].timestamp);

    const toRemove = entries.slice(0, segmentCache.size - CACHE_MAX_SIZE);
    for (const [url] of toRemove) {
      segmentCache.delete(url);
    }

    console.log(`Cache size limit reached. Removed ${toRemove.length} oldest entries. Current size: ${segmentCache.size}`);
  }

  if (expiredCount > 0) {
    console.log(`Cleaned up ${expiredCount} expired cache entries. Current size: ${segmentCache.size}`);
  }

  return segmentCache.size;
}

let cleanupInterval: any = null;
function startCacheCleanupInterval() {
  if (!cleanupInterval) {
    cleanupInterval = setInterval(cleanupCache, 30 * 60 * 1000);
    console.log('Started periodic cache cleanup interval');
  }
}

startCacheCleanupInterval();

async function prefetchSegment(url: string, headers: HeadersInit) {
  // Skip prefetching if cache is disabled
  if (isCacheDisabled()) {
    return;
  }

  if (segmentCache.size >= CACHE_MAX_SIZE) {
    cleanupCache();
  }

  const existing = segmentCache.get(url);
  const now = Date.now();
  if (existing && (now - existing.timestamp <= CACHE_EXPIRY_MS)) {
    return;
  }

  try {
    const response = await globalThis.fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': DEFAULT_UA,
        ...(headers as HeadersInit),
      }
    });

    if (!response.ok) {
      console.error(`Failed to prefetch TS segment: ${response.status} ${response.statusText}`);
      return;
    }

    const data = new Uint8Array(await response.arrayBuffer());

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });

    segmentCache.set(url, {
      data,
      headers: responseHeaders,
      timestamp: Date.now()
    });

    console.log(`Prefetched and cached segment: ${url}`);
  } catch (error) {
    console.error(`Error prefetching segment ${url}:`, error);
  }
}

export function getCachedSegment(url: string) {
  // Return undefined immediately if cache is disabled
  if (isCacheDisabled()) {
    return undefined;
  }

  const entry = segmentCache.get(url);
  if (entry) {
    if (Date.now() - entry.timestamp > CACHE_EXPIRY_MS) {
      segmentCache.delete(url);
      return undefined;
    }
    return entry;
  }
  return undefined;
}

export function getCacheStats() {
  const sizes = Array.from(segmentCache.values())
    .map(entry => entry.data.byteLength);

  const totalBytes = sizes.reduce((sum, size) => sum + size, 0);
  const avgBytes = sizes.length > 0 ? totalBytes / sizes.length : 0;

  return {
    entries: segmentCache.size,
    totalSizeMB: (totalBytes / (1024 * 1024)).toFixed(2),
    avgEntrySizeKB: (avgBytes / 1024).toFixed(2),
    maxSize: CACHE_MAX_SIZE,
    expiryHours: CACHE_EXPIRY_MS / (60 * 60 * 1000)
  };
}

/**
 * Rewrites the URI attribute of an HLS tag (#EXT-X-MEDIA, #EXT-X-KEY, #EXT-X-MAP, ...)
 * to point at the proxy, resolving relative URIs against the source playlist URL.
 */
function rewriteUriInTag(
  line: string,
  sourceUrl: string,
  baseProxyUrl: string,
  proxyPath: string,
  headers: Record<string, string>
): { line: string; resolvedUrl?: string } {
  const headersParam = encodeURIComponent(JSON.stringify(headers));

  const build = (rawUri: string) => {
    // Resolve relative URIs (e.g. "/range/xxx") against the source playlist URL
    const resolvedUrl = parseURL(rawUri, sourceUrl) ?? rawUri;
    const proxyUrl = `${baseProxyUrl}${proxyPath}?url=${encodeURIComponent(resolvedUrl)}&headers=${headersParam}`;
    return { proxyUrl, resolvedUrl };
  };

  // Quoted URI attribute (standard HLS form: URI="...")
  const quoted = line.match(/URI="([^"]*)"/i);
  if (quoted) {
    const { proxyUrl, resolvedUrl } = build(quoted[1]);
    return { line: line.replace(quoted[0], `URI="${proxyUrl}"`), resolvedUrl };
  }

  // Unquoted URI attribute (URI=...)
  const unquoted = line.match(/URI=([^\s,"]+)/i);
  if (unquoted) {
    const { proxyUrl, resolvedUrl } = build(unquoted[1]);
    return { line: line.replace(unquoted[0], `URI=${proxyUrl}`), resolvedUrl };
  }

  // Fallback: first absolute http(s) URL anywhere in the line (previous behaviour)
  const absolute = line.match(/https?:\/\/[^\s"]+/i);
  if (absolute) {
    const { proxyUrl, resolvedUrl } = build(absolute[0]);
    return { line: line.replace(absolute[0], proxyUrl), resolvedUrl };
  }

  return { line };
}

/**
 * Proxies m3u8 files and replaces the content to point to the proxy
 */
async function proxyM3U8(event: any) {
  const url = getQuery(event).url as string;
  const headersParam = getQuery(event).headers as string;

  if (!url) {
    return sendError(event, createError({
      statusCode: 400,
      statusMessage: 'URL parameter is required'
    }));
  }

  let headers: Record<string, string> = {};
  try {
    headers = headersParam ? JSON.parse(headersParam) : {};
  } catch (e) {
    return sendError(event, createError({
      statusCode: 400,
      statusMessage: 'Invalid headers format'
    }));
  }

  try {
    const response = await globalThis.fetch(url, {
      headers: {
        'User-Agent': DEFAULT_UA,
        ...(headers as HeadersInit),
      }
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      console.error(`Failed to fetch M3U8: ${response.status} ${response.statusText} for URL: ${url}`);
      console.error(`Response body: ${errorText}`);
      throw new Error(`Failed to fetch M3U8: ${response.status} ${response.statusText}`);
    }

    const m3u8Content = await response.text();

    // Get the base URL for the host
    const host = getRequestHost(event);
    const proto = getRequestProtocol(event);
    const baseProxyUrl = `${proto}://${host}`;

    if (m3u8Content.includes("RESOLUTION=")) {
      // This is a master playlist with multiple quality variants
      const lines = m3u8Content.split(/\r?\n/);
      const newLines: string[] = [];

      for (const line of lines) {
        if (line.startsWith("#")) {
          if (
            line.startsWith("#EXT-X-MEDIA:") ||
            line.startsWith("#EXT-X-I-FRAME-STREAM-INF:") ||
            line.startsWith("#EXT-X-SESSION-DATA:")
          ) {
            // Audio/subtitle renditions and I-frame playlists are m3u8 files -> m3u8-proxy
            // This now handles relative URIs like URI="/range/xxx" too.
            const { line: rewritten } = rewriteUriInTag(line, url, baseProxyUrl, '/m3u8-proxy', headers);
            newLines.push(rewritten);
          } else if (line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-SESSION-KEY:")) {
            // Encryption keys are binary files -> ts-proxy
            const { line: rewritten } = rewriteUriInTag(line, url, baseProxyUrl, '/ts-proxy', headers);
            newLines.push(rewritten);
          } else {
            newLines.push(line);
          }
        } else if (line.trim()) {
          // This is a quality variant URL
          const variantUrl = parseURL(line, url);
          if (variantUrl) {
            newLines.push(`${baseProxyUrl}/m3u8-proxy?url=${encodeURIComponent(variantUrl)}&headers=${encodeURIComponent(JSON.stringify(headers))}`);
          } else {
            newLines.push(line);
          }
        } else {
          // Empty line, preserve it
          newLines.push(line);
        }
      }

      setResponseHeaders(event, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': '*',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });

      return newLines.join("\n");
    } else {
      // This is a media playlist with segments
      const lines = m3u8Content.split(/\r?\n/);
      const newLines: string[] = [];

      const segmentUrls: string[] = [];

      for (const line of lines) {
        if (line.startsWith("#")) {
          if (line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-MAP:")) {
            // Keys and init segments are binary files -> ts-proxy
            const { line: rewritten, resolvedUrl } = rewriteUriInTag(line, url, baseProxyUrl, '/ts-proxy', headers);
            newLines.push(rewritten);

            // Prefetch the key if it resolved to an absolute URL and cache is enabled
            if (
              line.startsWith('#EXT-X-KEY:') &&
              resolvedUrl &&
              /^https?:\/\//i.test(resolvedUrl) &&
              !isCacheDisabled()
            ) {
              prefetchSegment(resolvedUrl, headers as HeadersInit);
            }
          } else if (line.startsWith("#EXT-X-MEDIA:")) {
            // Alternative renditions listed inside a media playlist -> m3u8-proxy
            const { line: rewritten } = rewriteUriInTag(line, url, baseProxyUrl, '/m3u8-proxy', headers);
            newLines.push(rewritten);
          } else if (/URI=/i.test(line)) {
            // Any other tag carrying a URI (e.g. #EXT-X-PART, #EXT-X-PRELOAD-HINT) -> ts-proxy
            const { line: rewritten } = rewriteUriInTag(line, url, baseProxyUrl, '/ts-proxy', headers);
            newLines.push(rewritten);
          } else {
            newLines.push(line);
          }
        } else if (line.trim()) {
          // This is a segment URL (.ts file)
          const segmentUrl = parseURL(line, url);
          if (segmentUrl) {
            segmentUrls.push(segmentUrl);

            newLines.push(`${baseProxyUrl}/ts-proxy?url=${encodeURIComponent(segmentUrl)}&headers=${encodeURIComponent(JSON.stringify(headers))}`);
          } else {
            newLines.push(line);
          }
        } else {
          // Comment or empty line, preserve it
          newLines.push(line);
        }
      }

      if (segmentUrls.length > 0) {
        console.log(`Starting to prefetch ${segmentUrls.length} segments for ${url}`);

        // Only perform cache operations if cache is enabled
        if (!isCacheDisabled()) {
          cleanupCache();

          Promise.all(segmentUrls.map(segmentUrl =>
            prefetchSegment(segmentUrl, headers as HeadersInit)
          )).catch(error => {
            console.error('Error prefetching segments:', error);
          });
        } else {
          console.log('Cache disabled - skipping prefetch operations');
        }
      }

      setResponseHeaders(event, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': '*',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });

      return newLines.join("\n");
    }
  } catch (error: any) {
    console.error('Error proxying M3U8:', error);
    return sendError(event, createError({
      statusCode: 500,
      statusMessage: error.message || 'Error proxying M3U8 file'
    }));
  }
}

export function handleCacheStats(event: any) {
  cleanupCache();
  setResponseHeaders(event, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-cache, no-store, must-revalidate'
  });
  return getCacheStats();
}

export default defineEventHandler(async (event) => {
  // Handle CORS preflight requests
  if (isPreflightRequest(event)) return handleCors(event, {});

  if (process.env.DISABLE_M3U8 === 'true') {
    return sendError(event, createError({
      statusCode: 404,
      statusMessage: 'M3U8 proxying is disabled'
    }));
  }

  if (event.path === '/cache-stats') {
    return handleCacheStats(event);
  }

  return await proxyM3U8(event);
});
