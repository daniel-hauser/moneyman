import type { CompanyTypes } from "israeli-bank-scrapers";
import puppeteer, {
  type Browser,
  type BrowserContext,
  type LaunchOptions,
  type Page,
} from "puppeteer";
import { createLogger } from "../utils/logger.js";
import {
  runInLoggerContext,
  loggerContextStore,
} from "../utils/asyncContext.js";
import type { DomainTracker } from "../security/domains.js";
import { solveTurnstile } from "./cloudflareSolver.js";

export const browserArgs = [
  "--disable-dev-shm-usage",
  "--no-sandbox",
  // Reduce easy automation fingerprints used by anti-bot providers.
  "--disable-blink-features=AutomationControlled",
];
const logger = createLogger("browser");

export async function createBrowser(
  executablePath?: string,
  signal?: AbortSignal,
  headless = true,
): Promise<Browser> {
  const options = {
    headless,
    args: browserArgs,
    executablePath: executablePath || undefined,
    signal,
    // Hide the "Chrome is being controlled by automated software" marker.
    ignoreDefaultArgs: ["--enable-automation"],
  } satisfies LaunchOptions;

  logger("Creating browser", options);
  return puppeteer.launch(options);
}

export async function createSecureBrowserContext(
  browser: Browser,
  companyId: CompanyTypes,
  initDomainTracking: DomainTracker["initDomainTracking"],
): Promise<BrowserContext> {
  const context = await browser.createBrowserContext();
  await initDomainTracking(context, companyId);
  return context;
}

const cfParam = "__cf_chl_rt_tk";

function buildUserAgentMetadata(userAgent: string, browserVersion: string) {
  const match = browserVersion.match(/Chrome\/((\d+)\.[\d.]+)/);
  if (!match) return undefined;
  const [, fullVersion, majorVersion] = match;
  const platform = userAgent.includes("Windows")
    ? "Windows"
    : userAgent.includes("Macintosh") || userAgent.includes("Mac OS X")
      ? "macOS"
      : "Linux";
  const architecture = process.arch === "arm64" ? "arm" : "x86";
  return {
    brands: [
      { brand: "Google Chrome", version: majorVersion },
      { brand: "Chromium", version: majorVersion },
      { brand: "Not_A Brand", version: "24" },
    ],
    fullVersionList: [
      { brand: "Google Chrome", version: fullVersion },
      { brand: "Chromium", version: fullVersion },
      { brand: "Not_A Brand", version: "24.0.0.0" },
    ],
    fullVersion,
    platform,
    platformVersion: "",
    architecture,
    model: "",
    mobile: false,
    bitness: "64",
    wow64: false,
  };
}

export async function preparePage(page: Page): Promise<void> {
  const activeContext = loggerContextStore.getStore();

  const userAgent = await page.evaluate(() => navigator.userAgent);
  if (userAgent.includes("HeadlessChrome/")) {
    const newUA = userAgent.replace("HeadlessChrome/", "Chrome/");
    // The UA string reduces Chrome's version to major.0.0.0.
    const userAgentMetadata = buildUserAgentMetadata(
      newUA,
      await page.browser().version(),
    );
    logger("Replacing headless user agent", {
      userAgent,
      newUA,
      userAgentMetadata,
    });
    await page.setUserAgent({ userAgent: newUA, userAgentMetadata });
  }

  await page.setExtraHTTPHeaders({
    "accept-language": "en-US,en;q=0.9,he;q=0.8",
  });
  await page.evaluateOnNewDocument(() => {
    // Apply lightweight stealth patches before page scripts run.
    Object.defineProperty(navigator, "webdriver", {
      get: () => undefined,
    });
    Object.defineProperty(navigator, "language", {
      get: () => "en-US",
    });
    Object.defineProperty(navigator, "languages", {
      get: () => ["en-US", "en", "he"],
    });
  });

  page.on(
    "framenavigated",
    runInLoggerContext((frame) => {
      const url = frame.url();
      if (!url || url === "about:blank") return;
      logger("Frame navigated", {
        url,
        parentFrameUrl: frame.parentFrame()?.url(),
      });
      if (url.includes(cfParam)) {
        logger("Cloudflare challenge detected");
        solveTurnstile(page).then(
          (res) => {
            logger(`Cloudflare challenge ended with ${res} for ${url}`);
          },
          (error) => {
            logger(`Cloudflare challenge failed for ${url}`, error);
          },
        );
      }
    }, activeContext),
  );
}
