import { describe, expect, it } from "vitest";
import { publicCellHref } from "./public-cell";
import { defaultViewState } from "./view-state";

describe("publicCellHref", () => {
  it("pairs a state with federal and hashes the issue slug", () => {
    expect(publicCellHref("TX", "athletics")).toBe("/?j=US,TX#issue-athletics");
  });

  it("uses a second column when the instrument is federal", () => {
    expect(publicCellHref("US", "grievance")).toBe("/?j=US,CA#issue-grievance");
  });

  it("omits the hash when no issue was tagged", () => {
    expect(publicCellHref("CA")).toBe("/?j=US,CA");
  });
});

describe("publicCellHref with a view state", () => {
  it("keeps active non-j filters and replaces j", () => {
    const state = {
      ...defaultViewState(),
      j: ["US", "NY", "TX"],
      st: ["enjoined" as const],
      it: ["statute" as const],
    };
    expect(publicCellHref("FL", "athletics", state)).toBe(
      "/?j=US,FL&it=statute&st=enjoined#issue-athletics"
    );
  });

  it("matches the legacy link when filters are default", () => {
    expect(publicCellHref("TX", null, defaultViewState())).toBe("/?j=US,TX");
    expect(publicCellHref("US", null, defaultViewState())).toBe("/?j=US,CA");
  });
});
