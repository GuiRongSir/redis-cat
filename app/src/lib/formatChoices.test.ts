import { describe, expect, it } from "vitest";

import {
  autoPickDecoder,
  autoPickViewer,
  BUILTIN_DECODERS,
  decoderEnabled,
  decoderMenu,
  moveEntry,
  normalizeAutoDecoders,
  normalizeDecoderOrder,
  normalizeDecoders,
  normalizeViewerOrder,
  normalizeViewers,
  REQUIRED_DECODER,
  REQUIRED_VIEWER,
  resolveDecoder,
  resolveViewer,
  viewerEnabled,
  viewerMenu,
} from "./formatChoices";
import { VIEWER_FORMATS } from "./viewer";

describe("normalizeDecoders", () => {
  it("offers everything when nothing was ever stored", () => {
    expect(normalizeDecoders(null)).toEqual([...BUILTIN_DECODERS]);
    expect(normalizeDecoders(undefined)).toEqual([...BUILTIN_DECODERS]);
  });

  it("keeps the locked decoder even when the stored set leaves it out", () => {
    expect(normalizeDecoders([])).toEqual([REQUIRED_DECODER]);
    expect(normalizeDecoders(["gzip"])).toEqual([REQUIRED_DECODER, "gzip"]);
  });

  it("drops ids this build no longer ships and keeps menu order", () => {
    expect(normalizeDecoders(["pickle", "gone", "base64"])).toEqual([
      REQUIRED_DECODER,
      "base64",
      "pickle",
    ]);
  });
});

describe("normalizeViewers", () => {
  it("offers every viewer by default", () => {
    expect(normalizeViewers(null)).toEqual([...VIEWER_FORMATS]);
  });

  it("always keeps raw", () => {
    expect(normalizeViewers([])).toEqual([REQUIRED_VIEWER]);
    expect(normalizeViewers(["hex"])).toEqual([REQUIRED_VIEWER, "hex"]);
  });
});

describe("enabled checks", () => {
  it("lets a custom decoder through whatever the set holds", () => {
    expect(decoderEnabled("custom-1", [REQUIRED_DECODER])).toBe(true);
  });

  it("locks none and raw, and follows the set for the rest", () => {
    expect(decoderEnabled("none", [])).toBe(true);
    expect(decoderEnabled("gzip", [REQUIRED_DECODER])).toBe(false);
    expect(viewerEnabled("raw", [])).toBe(true);
    expect(viewerEnabled("json", [REQUIRED_VIEWER])).toBe(false);
  });
});

describe("resolve", () => {
  it("falls back to the locked entry for a switched-off choice", () => {
    expect(resolveDecoder("gzip", [REQUIRED_DECODER])).toBe("none");
    expect(resolveViewer("json", [REQUIRED_VIEWER])).toBe("raw");
  });

  it("leaves an enabled choice alone", () => {
    expect(resolveDecoder("gzip", [REQUIRED_DECODER, "gzip"])).toBe("gzip");
    expect(resolveViewer("json", [...VIEWER_FORMATS])).toBe("json");
  });
});

describe("order", () => {
  it("keeps a stored order and appends what this build added", () => {
    expect(normalizeDecoderOrder(["pickle", "gzip"])).toEqual([
      "pickle",
      "gzip",
      "none",
      "base64",
      "deflate",
      "zstd",
      "lz4",
      "brotli",
      "msgpack",
    ]);
    expect(normalizeViewerOrder(["hex"])).toEqual([
      "hex",
      ...VIEWER_FORMATS.filter((format) => format !== "hex"),
    ]);
  });

  it("drops duplicates and ids this build no longer ships", () => {
    expect(normalizeDecoderOrder(["gzip", "gzip", "gone"])).toEqual([
      "gzip",
      ...BUILTIN_DECODERS.filter((id) => id !== "gzip"),
    ]);
  });

  it("falls back to build order when nothing was stored", () => {
    expect(normalizeDecoderOrder(null)).toEqual([...BUILTIN_DECODERS]);
    expect(normalizeViewerOrder(undefined)).toEqual([...VIEWER_FORMATS]);
  });
});

describe("moveEntry", () => {
  it("puts an entry ahead of another, or last", () => {
    expect(moveEntry(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
    expect(moveEntry(["a", "b", "c"], "a", null)).toEqual(["b", "c", "a"]);
    expect(moveEntry(["a", "b", "c"], "b", "c")).toEqual(["a", "b", "c"]);
  });
});

describe("menus", () => {
  it("lists what is offered in the dragged order, locked entries included", () => {
    const order = ["gzip", "pickle", ...BUILTIN_DECODERS];
    expect(decoderMenu(order, ["gzip", "pickle"])).toEqual([
      "gzip",
      "pickle",
      REQUIRED_DECODER,
    ]);
    expect(viewerMenu(["hex", ...VIEWER_FORMATS], ["hex"])).toEqual([
      "hex",
      REQUIRED_VIEWER,
    ]);
  });
});

describe("automatic picking", () => {
  const allAuto = [...BUILTIN_DECODERS];

  it("takes a recognised decoder while it is offered and automatic", () => {
    expect(autoPickDecoder("gzip", [REQUIRED_DECODER, "gzip"], allAuto)).toBe(
      "gzip",
    );
  });

  it("leaves the bytes alone when the guess is switched off or not automatic", () => {
    expect(autoPickDecoder("gzip", [REQUIRED_DECODER], allAuto)).toBe("none");
    expect(autoPickDecoder("gzip", [REQUIRED_DECODER, "gzip"], [])).toBe(
      "none",
    );
    expect(autoPickDecoder(null, allAuto, allAuto)).toBe("none");
  });

  it("picks a viewer by the same rule, raw needs no switch", () => {
    expect(
      autoPickViewer("json", [...VIEWER_FORMATS], [...VIEWER_FORMATS]),
    ).toBe("json");
    expect(autoPickViewer("json", [REQUIRED_VIEWER], [...VIEWER_FORMATS])).toBe(
      "raw",
    );
    expect(autoPickViewer("json", [...VIEWER_FORMATS], [REQUIRED_VIEWER])).toBe(
      "raw",
    );
    expect(autoPickViewer("raw", [...VIEWER_FORMATS], [])).toBe("raw");
  });
});

describe("normalize auto sets", () => {
  it("opens with everything automatic and drops unknown ids", () => {
    expect(normalizeAutoDecoders(null)).toEqual([...BUILTIN_DECODERS]);
    expect(normalizeAutoDecoders(["gzip", "gone"])).toEqual(["gzip"]);
  });
});
