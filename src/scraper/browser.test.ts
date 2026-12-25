import { mock } from "jest-mock-extended";
import type { Browser, BrowserContext, Frame, Page } from "puppeteer";
import { CompanyTypes } from "israeli-bank-scrapers";
import { maskHeadlessUserAgent } from "israeli-bank-scrapers/lib/helpers/browser.js";
import { createSecureBrowserContext, preparePage } from "./browser.js";
import { solveTurnstile } from "./cloudflareSolver.js";

jest.mock("./cloudflareSolver.js", () => ({
  solveTurnstile: jest.fn(async () => "success"),
}));

describe("preparePage", () => {
  const page = mock<Page>();
  const browser = mock<Browser>();
  const headedUA = "Mozilla/5.0 (X11; Linux x86_64) Chrome/157.0.0.0";
  const headlessUA = headedUA.replace("Chrome/", "HeadlessChrome/");

  beforeEach(() => {
    jest.clearAllMocks();
    page.evaluate.mockResolvedValue(headlessUA);
    page.browser.mockReturnValue(browser);
    browser.version.mockResolvedValue("Chrome/157.0.8123.45");
    page.setUserAgent.mockResolvedValue(undefined);
    page.setExtraHTTPHeaders.mockResolvedValue(undefined);
    page.evaluateOnNewDocument.mockResolvedValue({ identifier: "1" });
  });

  it.each([
    ["X11; Linux x86_64", "Linux"],
    ["Macintosh; Intel Mac OS X 10_15_7", "macOS"],
    ["Windows NT 10.0; Win64; x64", "Windows"],
  ])(
    "masks headless Chrome on %s without reducing client-hint versions",
    async (uaPlatform, platform) => {
      const userAgent = headlessUA.replace("X11; Linux x86_64", uaPlatform);
      page.evaluate.mockResolvedValue(userAgent);

      await preparePage(page);

      expect(page.setUserAgent).toHaveBeenCalledWith({
        userAgent: userAgent.replace("HeadlessChrome/", "Chrome/"),
        userAgentMetadata: expect.objectContaining({
          platform,
          fullVersion: "157.0.8123.45",
          fullVersionList: expect.arrayContaining([
            { brand: "Google Chrome", version: "157.0.8123.45" },
            { brand: "Chromium", version: "157.0.8123.45" },
          ]),
          brands: expect.arrayContaining([
            { brand: "Google Chrome", version: "157" },
          ]),
        }),
      });
      expect(page.setExtraHTTPHeaders).toHaveBeenCalledWith({
        "accept-language": "en-US,en;q=0.9,he;q=0.8",
      });
      expect(page.evaluateOnNewDocument).toHaveBeenCalledTimes(1);
    },
  );

  it("preserves headed Chrome's native UA and client hints", async () => {
    page.evaluate.mockResolvedValue(headedUA);

    await preparePage(page);

    expect(page.setUserAgent).not.toHaveBeenCalled();
    expect(browser.version).not.toHaveBeenCalled();
    expect(page.setExtraHTTPHeaders).toHaveBeenCalledTimes(1);
    expect(page.evaluateOnNewDocument).toHaveBeenCalledTimes(1);
  });

  it("does not let the dependency clear prepared client hints during login", async () => {
    page.setUserAgent.mockImplementation(async () => {
      page.evaluate.mockResolvedValue(headedUA);
    });

    await preparePage(page);
    await maskHeadlessUserAgent(page);

    expect(page.setUserAgent).toHaveBeenCalledTimes(1);
    expect(page.setUserAgent).toHaveBeenCalledWith(
      expect.objectContaining({ userAgentMetadata: expect.any(Object) }),
    );
  });

  it("propagates failed setup and does not install later patches or listeners", async () => {
    const error = new Error("UA override failed");
    page.setUserAgent.mockRejectedValueOnce(error);

    await expect(preparePage(page)).rejects.toBe(error);

    expect(page.setExtraHTTPHeaders).not.toHaveBeenCalled();
    expect(page.evaluateOnNewDocument).not.toHaveBeenCalled();
    expect(page.on).not.toHaveBeenCalled();
  });

  it("solves challenge navigations but ignores ordinary and blank frames", async () => {
    await preparePage(page);
    const [event, handler] = jest.mocked(page.on<"framenavigated">).mock
      .calls[0];
    expect(event).toBe("framenavigated");
    const frame = mock<Frame>();
    frame.parentFrame.mockReturnValue(null);
    for (const url of ["about:blank", "https://example.com/login"]) {
      frame.url.mockReturnValue(url);
      Reflect.apply(handler, page, [frame]);
    }
    expect(solveTurnstile).not.toHaveBeenCalled();

    frame.url.mockReturnValue("https://example.com/?__cf_chl_rt_tk=abc");
    Reflect.apply(handler, page, [frame]);
    expect(solveTurnstile).toHaveBeenCalledWith(page);
  });
});

it("retains domain tracking on the owned context without fire-and-forget page preparation", async () => {
  const browser = mock<Browser>();
  const context = mock<BrowserContext>();
  browser.createBrowserContext.mockResolvedValue(context);
  const tracking = Promise.withResolvers<void>();
  const initDomainTracking = jest.fn(() => tracking.promise);
  const creating = createSecureBrowserContext(
    browser,
    CompanyTypes.visaCal,
    initDomainTracking,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(initDomainTracking).toHaveBeenCalledWith(
    context,
    CompanyTypes.visaCal,
  );
  tracking.resolve();
  await expect(creating).resolves.toBe(context);
  expect(context.on).not.toHaveBeenCalled();
});
