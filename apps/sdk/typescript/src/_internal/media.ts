/**
 * Shared inline binary media stubbing for Amund TypeScript SDK (amund-agile#645).
 *
 * Replaces inline base64 / raw-byte media parts across OpenAI (Chat Completions
 * and Responses), Anthropic, Gemini, and OTel GenAI shapes with a compact
 * OTel GenAI-shaped blob stub containing no binary content and no hash:
 *
 *   {
 *     type: "blob",
 *     modality: "image" | "audio" | "video" | "document",
 *     mime_type: "<from part or data URI>",
 *     "amund.bytes": <decoded byte length>,
 *     "amund.stripped": true,
 *   }
 *
 * HTTP(S) URL references, provider file IDs, and plain text pass through
 * unchanged. Decoded byte length is computed arithmetically from base64 length
 * and padding without decoding the payload.
 */

export type MediaModality = "image" | "audio" | "video" | "document";

export interface BlobStub {
  type: "blob";
  modality: MediaModality;
  mime_type: string;
  "amund.bytes": number;
  "amund.stripped": true;
}

const VALID_MODALITIES: ReadonlySet<string> = new Set(["image", "audio", "video", "document"]);

const AUDIO_FORMAT_MIME: Readonly<Record<string, string>> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  mpeg: "audio/mpeg",
  ogg: "audio/ogg",
  opus: "audio/opus",
  flac: "audio/flac",
  aac: "audio/aac",
  m4a: "audio/mp4",
  webm: "audio/webm",
  pcm: "audio/pcm",
  pcm16: "audio/pcm",
};

const EXT_MIME: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  opus: "audio/opus",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
};

/** Compute decoded byte length from a base64 string without decoding it. */
export function decodedBase64Length(b64: string): number {
  if (!b64) return 0;
  let s = b64.trim();
  if (s.includes("\n") || s.includes("\r")) {
    s = s.replace(/[\r\n]/g, "");
  }
  const n = s.length;
  if (n === 0) return 0;
  const padding = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((n * 3) / 4) - padding);
}

/** Derive OTel GenAI modality from a MIME type. */
export function modalityFromMime(
  mimeType: string | undefined | null,
  fallback: MediaModality = "document",
): MediaModality {
  if (typeof mimeType === "string") {
    const prefix = mimeType.trim().toLowerCase().split("/", 1)[0];
    if (prefix === "image" || prefix === "audio" || prefix === "video") {
      return prefix;
    }
  }
  return VALID_MODALITIES.has(fallback) ? fallback : "document";
}

/** Parse `data:[<mime>][;base64],<payload>` -> `{ mimeType, byteLen }` or `null`. */
export function parseDataUri(uri: string): { mimeType: string; byteLen: number } | null {
  if (typeof uri !== "string" || !uri.startsWith("data:")) return null;
  const comma = uri.indexOf(",");
  if (comma === -1) return null;
  const header = uri.slice(5, comma);
  const payload = uri.slice(comma + 1);
  const parts = header
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean);
  const isBase64 = parts.some((p) => p.toLowerCase() === "base64");
  let mimeType = "application/octet-stream";
  for (const p of parts) {
    if (p.toLowerCase() !== "base64" && p.includes("/")) {
      mimeType = p.toLowerCase();
      break;
    }
  }
  const byteLen = isBase64
    ? decodedBase64Length(payload)
    : new TextEncoder().encode(payload).length;
  return { mimeType, byteLen };
}

/** Construct the canonical OTel GenAI-shaped blob stub (no content, no hash). */
export function makeBlobStub(
  mimeType: string | undefined | null,
  data?: string | Uint8Array | null,
  opts?: { byteLen?: number; fallbackModality?: MediaModality },
): BlobStub {
  const fallback = opts?.fallbackModality ?? "document";
  let resolvedMime =
    typeof mimeType === "string" && mimeType.trim().length > 0
      ? mimeType.trim()
      : "application/octet-stream";
  let byteLen = opts?.byteLen;
  if (byteLen === undefined) {
    if (data instanceof Uint8Array) {
      byteLen = data.byteLength;
    } else if (typeof data === "string") {
      const parsed = parseDataUri(data);
      if (parsed !== null) {
        if (resolvedMime === "application/octet-stream") {
          resolvedMime = parsed.mimeType;
        }
        byteLen = parsed.byteLen;
      } else {
        byteLen = decodedBase64Length(data);
      }
    } else {
      byteLen = 0;
    }
  }
  return {
    type: "blob",
    modality: modalityFromMime(resolvedMime, fallback),
    mime_type: resolvedMime,
    "amund.bytes": byteLen,
    "amund.stripped": true,
  };
}

function mimeFromFilename(filename: unknown): string | undefined {
  if (typeof filename !== "string" || !filename) return undefined;
  const dot = filename.lastIndexOf(".");
  if (dot === -1 || dot === filename.length - 1) return undefined;
  return EXT_MIME[filename.slice(dot + 1).toLowerCase()];
}

function audioMime(format: unknown): string {
  if (typeof format === "string" && format.trim().length > 0) {
    const key = format.trim().toLowerCase();
    if (key.includes("/")) return key;
    return AUDIO_FORMAT_MIME[key] ?? `audio/${key}`;
  }
  return "audio/octet-stream";
}

function isDataPayload(val: unknown): val is string | Uint8Array {
  return typeof val === "string" || val instanceof Uint8Array;
}

function isHttpUrl(val: unknown): boolean {
  if (val instanceof URL) return true;
  if (typeof val !== "string") return false;
  const lower = val.trim().toLowerCase();
  return lower.startsWith("http://") || lower.startsWith("https://");
}

const BASE64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** Raw bytes, or a string that decodes as base64 (never text such as a transcript). */
function isInlinePayload(val: unknown): val is string | Uint8Array {
  if (val instanceof Uint8Array) return true;
  if (typeof val !== "string" || val.length < 16 || isHttpUrl(val)) return false;
  if (parseDataUri(val) !== null) return true;
  // Fail closed: accept whitespace, URL-safe alphabet and missing padding.
  const compact = val.replace(/\s+/g, "");
  return compact.length % 4 !== 1 && BASE64_RE.test(compact);
}

function imageMime(format: unknown): string {
  if (typeof format === "string" && format.trim().length > 0) {
    const key = format.trim().toLowerCase();
    if (key.includes("/")) return key;
    return `image/${key === "jpg" ? "jpeg" : key}`;
  }
  return "image/png";
}

/**
 * Model outputs that carry media bytes beside useful fields (transcript, id, prompt): OpenAI
 * assistant audio, Responses image generation and audio output parts, Images API b64_json.
 * Only the bytes field becomes a stub; the rest of the item is kept.
 */
function tryStubOutput(part: Record<string, unknown>): Record<string, unknown> | null {
  const partType = part.type;
  if (isInlinePayload(part.data) && ("transcript" in part || "expires_at" in part)) {
    return {
      ...part,
      data: makeBlobStub("audio/octet-stream", part.data, { fallbackModality: "audio" }),
    };
  }
  if (partType === "image_generation_call" && isInlinePayload(part.result)) {
    return {
      ...part,
      result: makeBlobStub(imageMime(part.output_format), part.result, {
        fallbackModality: "image",
      }),
    };
  }
  if ((partType === "output_audio" || partType === "audio") && isInlinePayload(part.data)) {
    return {
      ...part,
      data: makeBlobStub(audioMime(part.format), part.data, { fallbackModality: "audio" }),
    };
  }
  if (isInlinePayload(part.b64_json)) {
    return {
      ...part,
      b64_json: makeBlobStub(imageMime(part.output_format), part.b64_json, {
        fallbackModality: "image",
      }),
    };
  }
  return null;
}

function tryStubObject(part: Record<string, unknown>): BlobStub | null {
  const partType = part.type;

  // Already a stripped blob stub — leave untouched (idempotent).
  if (partType === "blob" && part["amund.stripped"] === true && !("content" in part)) {
    return null;
  }

  // OTel GenAI BlobPart with inline content.
  if (partType === "blob" && isDataPayload(part.content)) {
    const mod =
      typeof part.modality === "string" && VALID_MODALITIES.has(part.modality)
        ? (part.modality as MediaModality)
        : "document";
    const mime =
      typeof part.mime_type === "string"
        ? part.mime_type
        : typeof part.mimeType === "string"
          ? part.mimeType
          : undefined;
    return makeBlobStub(mime, part.content, { fallbackModality: mod });
  }

  // OpenAI Chat Completions: { type: "image_url", image_url: { url: "data:..." } }
  if (partType === "image_url") {
    const img = part.image_url;
    const url =
      typeof img === "string"
        ? img
        : img !== null && typeof img === "object"
          ? (img as Record<string, unknown>).url
          : undefined;
    if (typeof url === "string") {
      const parsed = parseDataUri(url);
      if (parsed !== null) {
        return makeBlobStub(parsed.mimeType, undefined, {
          byteLen: parsed.byteLen,
          fallbackModality: "image",
        });
      }
    }
    return null;
  }

  // OpenAI Chat Completions: { type: "input_audio", input_audio: { data, format } }
  if (partType === "input_audio") {
    const audio = part.input_audio;
    if (
      audio !== null &&
      typeof audio === "object" &&
      isDataPayload((audio as Record<string, unknown>).data)
    ) {
      const a = audio as Record<string, unknown>;
      return makeBlobStub(audioMime(a.format), a.data as string | Uint8Array, {
        fallbackModality: "audio",
      });
    }
    return null;
  }

  // OpenAI Chat Completions: { type: "file", file: { file_data, filename? } }
  if (partType === "file") {
    const fileObj = part.file;
    if (
      fileObj !== null &&
      typeof fileObj === "object" &&
      isDataPayload((fileObj as Record<string, unknown>).file_data)
    ) {
      const f = fileObj as Record<string, unknown>;
      return makeBlobStub(mimeFromFilename(f.filename), f.file_data as string | Uint8Array, {
        fallbackModality: "document",
      });
    }
  }

  // OpenAI Responses API: { type: "input_image", image_url: "data:..." }
  if (partType === "input_image") {
    const img = part.image_url;
    const url =
      typeof img === "string"
        ? img
        : img !== null && typeof img === "object"
          ? (img as Record<string, unknown>).url
          : undefined;
    if (typeof url === "string") {
      const parsed = parseDataUri(url);
      if (parsed !== null) {
        return makeBlobStub(parsed.mimeType, undefined, {
          byteLen: parsed.byteLen,
          fallbackModality: "image",
        });
      }
    }
    return null;
  }

  // OpenAI Responses API: { type: "input_file", file_data, filename? }
  if (partType === "input_file" && isDataPayload(part.file_data)) {
    return makeBlobStub(mimeFromFilename(part.filename), part.file_data, {
      fallbackModality: "document",
    });
  }

  // Anthropic: { type: "image" | "document", source: { type: "base64", media_type, data } }
  if (partType === "image" || partType === "document") {
    const source = part.source;
    if (source !== null && typeof source === "object") {
      const s = source as Record<string, unknown>;
      if (s.type === "base64" && isDataPayload(s.data)) {
        const mime =
          typeof s.media_type === "string"
            ? s.media_type
            : typeof s.mediaType === "string"
              ? s.mediaType
              : undefined;
        return makeBlobStub(mime, s.data, {
          fallbackModality: partType === "image" ? "image" : "document",
        });
      }
    }
  }

  // LangChain standard (source_type="base64") and v1 ("base64" key) blocks
  if (partType === "image" || partType === "audio" || partType === "video" || partType === "file") {
    const fallbackMod: MediaModality = partType === "file" ? "document" : partType;
    const mime =
      typeof part.mime_type === "string"
        ? part.mime_type
        : typeof part.mimeType === "string"
          ? part.mimeType
          : typeof part.mediaType === "string"
            ? part.mediaType
            : undefined;
    if (part.source_type === "base64" && isDataPayload(part.data)) {
      return makeBlobStub(mime, part.data, { fallbackModality: fallbackMod });
    }
    if (isDataPayload(part.base64)) {
      return makeBlobStub(mime, part.base64, { fallbackModality: fallbackMod });
    }
  }

  // Vercel AI SDK image part: { type: "image", image: <base64|Uint8Array>, mediaType? }
  if (partType === "image" && "image" in part) {
    const imgVal = part.image;
    if (isDataPayload(imgVal) && !isHttpUrl(imgVal)) {
      let mime =
        typeof part.mediaType === "string"
          ? part.mediaType
          : typeof part.mimeType === "string"
            ? part.mimeType
            : typeof part.mime_type === "string"
              ? part.mime_type
              : undefined;
      if (mime === undefined && !(typeof imgVal === "string" && imgVal.startsWith("data:"))) {
        mime = "image/octet-stream";
      }
      return makeBlobStub(mime, imgVal, { fallbackModality: "image" });
    }
  }

  // Vercel AI SDK file part: { type: "file", data: <base64|Uint8Array>, mediaType?, filename? }
  if (partType === "file" && "data" in part && !("source_type" in part)) {
    const dataVal = part.data;
    if (isDataPayload(dataVal) && !isHttpUrl(dataVal)) {
      const mime =
        typeof part.mediaType === "string"
          ? part.mediaType
          : typeof part.mimeType === "string"
            ? part.mimeType
            : typeof part.mime_type === "string"
              ? part.mime_type
              : mimeFromFilename(part.filename);
      return makeBlobStub(mime, dataVal, { fallbackModality: "document" });
    }
  }

  // Gemini: { inline_data: { mime_type, data } } or { inlineData: { mimeType, data } }
  const inline = "inline_data" in part ? part.inline_data : part.inlineData;
  if (inline !== null && typeof inline === "object") {
    const i = inline as Record<string, unknown>;
    if (isDataPayload(i.data)) {
      const mime =
        typeof i.mime_type === "string"
          ? i.mime_type
          : typeof i.mimeType === "string"
            ? i.mimeType
            : undefined;
      return makeBlobStub(mime, i.data, { fallbackModality: "document" });
    }
  }

  // Generic OTel GenAI URI part carrying a data: URI.
  if (partType === "uri" && typeof part.uri === "string") {
    const parsed = parseDataUri(part.uri);
    if (parsed !== null) {
      const mod =
        typeof part.modality === "string" && VALID_MODALITIES.has(part.modality)
          ? (part.modality as MediaModality)
          : "document";
      const mime = typeof part.mime_type === "string" ? part.mime_type : parsed.mimeType;
      return makeBlobStub(mime, undefined, {
        byteLen: parsed.byteLen,
        fallbackModality: mod,
      });
    }
  }

  return null;
}

export function stripInlineMediaWithCount(
  value: unknown,
  maxDepth: number = 32,
): { value: unknown; stripped: number } {
  if (maxDepth <= 0 || value === null || value === undefined || typeof value !== "object") {
    return { value, stripped: 0 };
  }

  if (Array.isArray(value)) {
    let total = 0;
    let changed = false;
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const res = stripInlineMediaWithCount(value[i], maxDepth - 1);
      out[i] = res.value;
      if (res.stripped > 0) {
        total += res.stripped;
        changed = true;
      }
    }
    return { value: changed ? out : value, stripped: total };
  }

  const obj = value as Record<string, unknown>;
  const output = tryStubOutput(obj);
  if (output !== null) {
    // Kept fields may hold more media (a second bytes field): scan them too.
    const rest = stripInlineMediaWithCount(output, maxDepth - 1);
    return { value: rest.value, stripped: rest.stripped + 1 };
  }
  const stub = tryStubObject(obj);
  if (stub !== null) {
    return { value: stub, stripped: 1 };
  }

  let total = 0;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const res = stripInlineMediaWithCount(v, maxDepth - 1);
    out[k] = res.value;
    if (res.stripped > 0) {
      total += res.stripped;
      changed = true;
    }
  }
  return { value: changed ? out : value, stripped: total };
}

/** Replace inline binary media parts with OTel GenAI-shaped blob stubs. */
export function stripInlineMedia<T>(value: T): T {
  return stripInlineMediaWithCount(value).value as T;
}
