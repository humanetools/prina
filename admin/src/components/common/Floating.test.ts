import { describe, expect, it } from "vitest";
import { placeUnder } from "./Floating";

describe("where a list opens", () => {
  it("under the field while there is room", () => expect(placeUnder({ top: 100, bottom: 140 }, 1000, 350)).toEqual({ up: false, maxHeight: 848 }));
  it("above it at the bottom of the window", () => expect(placeUnder({ top: 900, bottom: 940 }, 1000, 350)).toEqual({ up: true, maxHeight: 888 }));
  it("a short list stays under when it fits", () => expect(placeUnder({ top: 900, bottom: 940 }, 1000, 40)).toEqual({ up: false, maxHeight: 48 }));
  it("the larger side in a low window", () => expect(placeUnder({ top: 60, bottom: 100 }, 260, 350)).toEqual({ up: false, maxHeight: 148 }));
});
