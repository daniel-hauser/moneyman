import { mock } from "jest-mock-extended";
import type { Frame, Page } from "puppeteer";
import { buildUserAgentMetadata, preparePage } from "./browser.js";
import { solveTurnstile } from "./cloudflareSolver.js";

jest.mock("./cloudflareSolver.js", () => ({
  solveTurnstile: jest.fn(async () => "success"),
}));

describe("buildUserAgentMetadata", () => {
  it("extracts Chrome version and Linux platform metadata", () => {
    const metadata = buildUserAgentMetadata(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
    );

    expect(metadata).toEqual({
      brands: [
        { brand: "Google Chrome", version: "157" },
        { brand: "Chromium", version: "157" },
        { brand: "Not_A Brand", version: "24" },
      ],
      fullVersionList: [
        { brand: "Google Chrome", version: "157.0.0.0" },
        { brand: "Chromium", version: "157.0.0.0" },
        { brand: "Not_A Brand", version: "24.0.0.0" },
      ],
      fullVersion: "157.0.0.0",
      platform: "Linux",
      platformVersion: "",
      architecture: process.arch === "arm64" ? "arm" : "x86",
      model: "",
      mobile: false,
      bitness: "64",
      wow64: false,
    });
  });

  it("detects macOS and Windows platforms", () => {
    expect(
      buildUserAgentMetadata(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36",
      )?.platform,
    ).toBe("macOS");
    expect(
      buildUserAgentMetadata(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36",
      )?.platform,
    ).toBe("Windows");
  });

  it("returns undefined for non-Chrome user agents", () => {
    expect(buildUserAgentMetadata("Mozilla/5.0 Firefox/130.0")).toBeUndefined();
  });
});

describe("preparePage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("replaces HeadlessChrome UA with consistent metadata and applies stealth patches", async () => {
    const page = mock<Page>();
    page.evaluate.mockResolvedValue(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/157.0.0.0 Safari/537.36",
    );
    page.setUserAgent.mockResolvedValue(undefined);
    page.setExtraHTTPHeaders.mockResolvedValue(undefined);
    page.evaluateOnNewDocument.mockResolvedValue({ identifier: "1" });

    await preparePage(page);

    expect(page.setUserAgent).toHaveBeenCalledWith({
      userAgent:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
      userAgentMetadata: expect.objectContaining({
        fullVersion: "157.0.0.0",
        platform: "Linux",
        brands: expect.arrayContaining([
          { brand: "Google Chrome", version: "157" },
        ]),
      }),
    });
    expect(page.setExtraHTTPHeaders).toHaveBeenCalledWith({
      "accept-language": "en-US,en;q=0.9,he;q=0.8",
    });
    expect(page.evaluateOnNewDocument).toHaveBeenCalledTimes(1);
    expect(page.on).toHaveBeenCalledWith(
      "framenavigated",
      expect.any(Function),
    );
  });

  it("does not override user agent in headed mode", async () => {
    const page = mock<Page>();
    page.evaluate.mockResolvedValue(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
    );
    page.setExtraHTTPHeaders.mockResolvedValue(undefined);
    page.evaluateOnNewDocument.mockResolvedValue({ identifier: "1" });

    await preparePage(page);

    expect(page.setUserAgent).not.toHaveBeenCalled();
    expect(page.setExtraHTTPHeaders).toHaveBeenCalledTimes(1);
    expect(page.evaluateOnNewDocument).toHaveBeenCalledTimes(1);
  });

  it("invokes solveTurnstile when a Cloudflare challenge URL is navigated", async () => {
    const page = mock<Page>();
    page.evaluate.mockResolvedValue(
      "Mozilla/5.0 (X11; Linux x86_64) Chrome/157.0.0.0 Safari/537.36",
    );
    page.setExtraHTTPHeaders.mockResolvedValue(undefined);
    page.evaluateOnNewDocument.mockResolvedValue({ identifier: "1" });

    let navHandler: ((frame: Frame) => void) | undefined;
    page.on.mockImplementation(((event: string, handler: any) => {
      if (event === "framenavigated") {
        navHandler = handler;
      }
      return page;
    }) as any);

    await preparePage(page);

    const frame = mock<Frame>();
    frame.url.mockReturnValue("https://example.com/?__cf_chl_rt_tk=abc");
    frame.parentFrame.mockReturnValue(null);
    navHandler?.(frame);

    expect(solveTurnstile).toHaveBeenCalledWith(page);
  });
});
