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
