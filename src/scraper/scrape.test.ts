import { CompanyTypes, type ScraperOptions } from "israeli-bank-scrapers";
import { getAccountTransactions } from "./scrape";
import { mock, mockClear } from "jest-mock-extended";
import { type BrowserContext, type Page } from "puppeteer";
import { scraperOptions as defaults } from "./index.js";
import { ScraperErrorTypes } from "israeli-bank-scrapers/lib/scrapers/errors.js";

describe("getAccountTransactions", () => {
  const onProgress = jest.fn();
  const browserPage = mock<Page>();
  const browserContext = mock<BrowserContext>({
    newPage: jest.fn().mockResolvedValue(browserPage),
  });

  const account = {
    companyId: CompanyTypes.hapoalim,
    username: "username",
    password: "password",
  };

  const scraperOptions: ScraperOptions = {
    // Safe to remove when israeli-bank-scrapers upgrades to puppeteer 25+
    browserContext: browserContext as any,
    startDate: new Date(),
    companyId: account.companyId,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockClear(browserContext);
    mockClear(browserPage);
  });

  it("should create a scraper and a page", async () => {
    const result = await getAccountTransactions(
      account,
      scraperOptions,
      onProgress,
    );

    expect(result).toBeDefined();
    expect(result.success).toBeFalsy(); // because we didn't mock the scraper

    expect(browserContext.newPage).toHaveBeenCalledTimes(1);
    expect(browserPage.close).toHaveBeenCalledTimes(1);

    expect(onProgress).toHaveBeenNthCalledWith(
      1,
      account.companyId,
      "START_SCRAPING",
    );
    expect(onProgress).toHaveBeenLastCalledWith(
      account.companyId,
      "END_SCRAPING",
    );
  });

  it("awaits page preparation before login navigation and closes the page", async () => {
    const preparation = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const preparePage = jest.fn(() => {
      entered.resolve();
      return preparation.promise;
    });
    const scraping = getAccountTransactions(
      account,
      { ...scraperOptions, preparePage },
      onProgress,
    );

    await entered.promise;
    expect(browserPage.setViewport).not.toHaveBeenCalled();
    expect(browserPage.goto).not.toHaveBeenCalled();
    preparation.resolve();
    await scraping;

    expect(browserPage.setViewport).toHaveBeenCalledTimes(1);
    expect(browserPage.goto).toHaveBeenCalled();
    expect(browserPage.close).toHaveBeenCalledTimes(1);
  });

  it("reports page preparation errors without attempting login", async () => {
    const result = await getAccountTransactions(
      account,
      {
        ...scraperOptions,
        preparePage: async () => {
          throw new Error("page preparation failed");
        },
      },
      onProgress,
    );

    expect(result).toMatchObject({
      success: false,
      errorType: ScraperErrorTypes.Generic,
      errorMessage: "Error: page preparation failed",
    });
    expect(browserPage.setViewport).not.toHaveBeenCalled();
    expect(browserPage.goto).not.toHaveBeenCalled();
  });

  it("keeps Visa-Cal's prepared browser identity when navigating to login", async () => {
    browserPage.evaluate.mockResolvedValue(
      "Mozilla/5.0 (X11; Linux x86_64) Chrome/157.0.0.0",
    );
    browserPage.waitForRequest.mockRejectedValueOnce(
      new Error("synthetic authorization stop"),
    );
    browserPage.goto.mockRejectedValueOnce(
      new Error("synthetic navigation stop"),
    );

    const result = await getAccountTransactions(
      {
        companyId: CompanyTypes.visaCal,
        username: "user",
        password: "password",
      },
      { ...scraperOptions, ...defaults, companyId: CompanyTypes.visaCal },
      onProgress,
    );

    expect(result.errorMessage).toBe("synthetic navigation stop");
    expect(browserPage.goto).toHaveBeenCalled();
    expect(browserPage.setUserAgent).not.toHaveBeenCalled();
    expect(browserPage.close).toHaveBeenCalledTimes(1);
  });
});
