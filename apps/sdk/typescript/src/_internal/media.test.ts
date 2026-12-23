import { describe, expect, it } from "vitest";

import { captureInputMessages } from "./llm-io";
import { decodedBase64Length, stripInlineMedia, stripInlineMediaWithCount } from "./media";

function b64OfBytes(n: number): string {
  return Buffer.alloc(n, 0x78).toString("base64");
}

describe("media inline stubbing (amund-agile#645)", () => {
  it("computes decoded base64 byte length without decoding", () => {
    for (const n of [0, 1, 2, 3, 4, 17, 1024, 1_048_576]) {
      expect(decodedBase64Length(b64OfBytes(n))).toBe(n);
    }
  });

  it("stubs OpenAI chat inline media parts and leaves URLs, file IDs, and text unchanged", () => {
    const captured = captureInputMessages([
      {
        role: "user",
        content: [
          { type: "text", text: "Analyze these" },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${b64OfBytes(120)}` },
          },
          {
            type: "image_url",
            image_url: { url: "https://example.com/photo.png" },
          },
          {
            type: "input_audio",
            input_audio: { data: b64OfBytes(340), format: "wav" },
          },
          {
            type: "file",
            file: {
              file_data: `data:application/pdf;base64,${b64OfBytes(512)}`,
              filename: "report.pdf",
            },
          },
          {
            type: "file",
            file: { file_id: "file-abc123" },
          },
        ],
      },
    ]);

    const parts = captured?.messages[0]?.content as unknown[];
    expect(parts[0]).toEqual({ type: "text", text: "Analyze these" });
    expect(parts[1]).toEqual({
      type: "blob",
      modality: "image",
      mime_type: "image/png",
      "amund.bytes": 120,
      "amund.stripped": true,
    });
    expect(parts[2]).toEqual({
      type: "image_url",
      image_url: { url: "https://example.com/photo.png" },
    });
    expect(parts[3]).toEqual({
      type: "blob",
      modality: "audio",
      mime_type: "audio/wav",
      "amund.bytes": 340,
      "amund.stripped": true,
    });
    expect(parts[4]).toEqual({
      type: "blob",
      modality: "document",
      mime_type: "application/pdf",
      "amund.bytes": 512,
      "amund.stripped": true,
    });
    expect(parts[5]).toEqual({
      type: "file",
      file: { file_id: "file-abc123" },
    });
    expect(JSON.stringify(captured)).not.toContain("sha256");
  });

  it("stubs OpenAI Responses input_image and input_file while preserving URLs and file_ids", () => {
    const captured = captureInputMessages([
      {
        role: "user",
        content: [
          { type: "input_text", text: "Describe" },
          {
            type: "input_image",
            image_url: `data:image/jpeg;base64,${b64OfBytes(250)}`,
          },
          {
            type: "input_image",
            image_url: "https://cdn.example.com/pic.jpg",
          },
          {
            type: "input_file",
            file_data: b64OfBytes(600),
            filename: "notes.pdf",
          },
          {
            type: "input_file",
            file_id: "file-xyz",
          },
        ],
      },
    ]);

    const parts = captured?.messages[0]?.content as unknown[];
    expect(parts[0]).toEqual({ type: "input_text", text: "Describe" });
    expect(parts[1]).toEqual({
      type: "blob",
      modality: "image",
      mime_type: "image/jpeg",
      "amund.bytes": 250,
      "amund.stripped": true,
    });
    expect(parts[2]).toEqual({
      type: "input_image",
      image_url: "https://cdn.example.com/pic.jpg",
    });
    expect(parts[3]).toEqual({
      type: "blob",
      modality: "document",
      mime_type: "application/pdf",
      "amund.bytes": 600,
      "amund.stripped": true,
    });
    expect(parts[4]).toEqual({ type: "input_file", file_id: "file-xyz" });
  });

  it("stubs Anthropic base64 image and document blocks while preserving url blocks", () => {
    const captured = captureInputMessages([
      {
        role: "user",
        content: [
          { type: "text", text: "Check this" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/webp",
              data: b64OfBytes(400),
            },
          },
          {
            type: "image",
            source: { type: "url", url: "https://example.com/a.webp" },
          },
          {
            type: "document",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: b64OfBytes(800),
            },
          },
        ],
      },
    ]);

    const parts = captured?.messages[0]?.content as unknown[];
    expect(parts[0]).toEqual({ type: "text", text: "Check this" });
    expect(parts[1]).toEqual({
      type: "blob",
      modality: "image",
      mime_type: "image/webp",
      "amund.bytes": 400,
      "amund.stripped": true,
    });
    expect(parts[2]).toEqual({
      type: "image",
      source: { type: "url", url: "https://example.com/a.webp" },
    });
    expect(parts[3]).toEqual({
      type: "blob",
      modality: "document",
      mime_type: "application/pdf",
      "amund.bytes": 800,
      "amund.stripped": true,
    });
  });

  it("stubs Gemini inline_data / inlineData and defaults unknown modality to document", () => {
    const out1 = stripInlineMedia({
      inline_data: { mime_type: "video/mp4", data: b64OfBytes(1000) },
    });
    expect(out1).toEqual({
      type: "blob",
      modality: "video",
      mime_type: "video/mp4",
      "amund.bytes": 1000,
      "amund.stripped": true,
    });

    const res2 = stripInlineMediaWithCount({
      inlineData: {
        mimeType: "application/vnd.custom+bin",
        data: b64OfBytes(42),
      },
    });
    expect(res2.stripped).toBe(1);
    expect(res2.value).toEqual({
      type: "blob",
      modality: "document",
      mime_type: "application/vnd.custom+bin",
      "amund.bytes": 42,
      "amund.stripped": true,
    });
  });

  it("keeps a 1 MB image well under the 512 KB field limit", () => {
    const captured = captureInputMessages([
      {
        role: "user",
        content: [
          { type: "text", text: "Caption" },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${b64OfBytes(1_048_576)}` },
          },
        ],
      },
    ]);
    const serialized = new TextEncoder().encode(JSON.stringify(captured));
    expect(serialized.byteLength).toBeLessThan(512 * 1024);
    const parts = captured?.messages[0]?.content as Array<Record<string, unknown>>;
    expect(parts[1]?.["amund.bytes"]).toBe(1_048_576);
  });

  it("stubs Vercel AI SDK image/file parts and LangChain standard/v1 blocks while keeping URLs", () => {
    const captured = captureInputMessages([
      {
        role: "user",
        content: [
          { type: "image", image: b64OfBytes(300), mediaType: "image/jpeg" },
          { type: "image", image: new Uint8Array(128), mediaType: "image/png" },
          { type: "image", image: "https://example.com/v.jpg" },
          { type: "image", image: new URL("https://example.com/url-obj.jpg") },
          {
            type: "file",
            data: b64OfBytes(700),
            mediaType: "application/pdf",
            filename: "doc.pdf",
          },
          {
            type: "file",
            data: "https://example.com/doc.pdf",
            mediaType: "application/pdf",
          },
          {
            type: "image",
            source_type: "base64",
            data: b64OfBytes(220),
            mime_type: "image/png",
          },
          {
            type: "image",
            source_type: "url",
            url: "https://example.com/lc.png",
          },
          {
            type: "audio",
            base64: b64OfBytes(440),
            mime_type: "audio/wav",
          },
        ],
      },
    ]);

    const parts = captured?.messages[0]?.content as unknown[];
    expect(parts[0]).toEqual({
      type: "blob",
      modality: "image",
      mime_type: "image/jpeg",
      "amund.bytes": 300,
      "amund.stripped": true,
    });
    expect(parts[1]).toEqual({
      type: "blob",
      modality: "image",
      mime_type: "image/png",
      "amund.bytes": 128,
      "amund.stripped": true,
    });
    expect(parts[2]).toEqual({ type: "image", image: "https://example.com/v.jpg" });
    expect((parts[3] as { image: URL }).image).toBeInstanceOf(URL);
    expect(parts[4]).toEqual({
      type: "blob",
      modality: "document",
      mime_type: "application/pdf",
      "amund.bytes": 700,
      "amund.stripped": true,
    });
    expect(parts[5]).toEqual({
      type: "file",
      data: "https://example.com/doc.pdf",
      mediaType: "application/pdf",
    });
    expect(parts[6]).toEqual({
      type: "blob",
      modality: "image",
      mime_type: "image/png",
      "amund.bytes": 220,
      "amund.stripped": true,
    });
    expect(parts[7]).toEqual({
      type: "image",
      source_type: "url",
      url: "https://example.com/lc.png",
    });
    expect(parts[8]).toEqual({
      type: "blob",
      modality: "audio",
      mime_type: "audio/wav",
      "amund.bytes": 440,
      "amund.stripped": true,
    });
  });

  it("is idempotent on existing stubs and leaves plain text unchanged", () => {
    const stub = {
      type: "blob",
      modality: "image",
      mime_type: "image/png",
      "amund.bytes": 123,
      "amund.stripped": true,
    };
    const res = stripInlineMediaWithCount(stub);
    expect(res.stripped).toBe(0);
    expect(res.value).toEqual(stub);
    expect(stripInlineMedia("hello world")).toBe("hello world");
  });
});

describe("output-side media stubbing (amund-agile#645)", () => {
  const B64 = Buffer.alloc(3000, 0x41).toString("base64");
  const stub = (modality: string, mime: string) => ({
    type: "blob",
    modality,
    mime_type: mime,
    "amund.bytes": 3000,
    "amund.stripped": true,
  });

  it("stubs assistant audio but keeps the transcript", () => {
    const { value, stripped } = stripInlineMediaWithCount({
      role: "assistant",
      audio: { id: "a1", data: B64, transcript: "hi", expires_at: 1 },
    });
    expect(stripped).toBe(1);
    expect(value).toEqual({
      role: "assistant",
      audio: {
        id: "a1",
        data: stub("audio", "audio/octet-stream"),
        transcript: "hi",
        expires_at: 1,
      },
    });
  });

  it("stubs Responses image generation, output audio and Images API b64_json", () => {
    const { value, stripped } = stripInlineMediaWithCount([
      { type: "image_generation_call", id: "ig1", result: B64, output_format: "webp" },
      { type: "output_audio", data: B64, transcript: "ok" },
      { data: [{ b64_json: B64, revised_prompt: "a cat" }] },
    ]);
    expect(stripped).toBe(3);
    const [img, audio, images] = value as Record<string, unknown>[];
    expect(img).toEqual({
      type: "image_generation_call",
      id: "ig1",
      result: stub("image", "image/webp"),
      output_format: "webp",
    });
    expect(audio).toEqual({
      type: "output_audio",
      data: stub("audio", "audio/octet-stream"),
      transcript: "ok",
    });
    expect(images).toEqual({
      data: [{ b64_json: stub("image", "image/png"), revised_prompt: "a cat" }],
    });
  });

  it("leaves text and URLs beside these keys alone, and is idempotent", () => {
    const keep = {
      audio: { data: "not base64, a sentence.", transcript: "x" },
      img: { type: "image_generation_call", result: "https://cdn.example.com/a.png" },
      b: { b64_json: "short" },
    };
    expect(stripInlineMediaWithCount(keep)).toEqual({ value: keep, stripped: 0 });
    const once = stripInlineMedia({ audio: { data: B64, transcript: "t" } });
    expect(stripInlineMediaWithCount(once)).toEqual({ value: once, stripped: 0 });
  });

  it("strips sibling media in a stubbed item and accepts loose base64", () => {
    const item = {
      type: "image_generation_call",
      result: B64,
      extra: { type: "input_audio", input_audio: { data: B64, format: "wav" } },
      b64_json: B64,
    };
    const res = stripInlineMediaWithCount(item);
    expect(res.stripped).toBe(3);
    expect(JSON.stringify(res.value)).not.toContain(B64.slice(0, 40));
    const raw = Buffer.alloc(3000, 0xfb).toString("base64url");
    const wrapped = raw.replace(/(.{76})/g, "$1\n ");
    for (const data of [raw, wrapped, `data:audio/wav;base64,${B64}`]) {
      const r = stripInlineMediaWithCount({ data, transcript: "t" });
      expect(r.stripped).toBe(1);
    }
  });
});
