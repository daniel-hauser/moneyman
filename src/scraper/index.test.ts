import { mock } from "jest-mock-extended";
import type { Browser } from "puppeteer";
import { CompanyTypes } from "israeli-bank-scrapers";
import { scrapeAccounts } from "./index.js";
import {
  createBrowser,
  createSecureBrowserContext,
  preparePage,
} from "./browser.js";
import { getAccountTransactions } from "./scrape.js";
import { getFailureScreenShotPath } from "../utils/failureScreenshot.js";
import type { RunTiming, ScraperConfig } from "../types.js";

jest.mock("./browser.js", () => ({
  createBrowser: jest.fn(),
  createSecureBrowserContext: jest.fn(),
  preparePage: jest.fn(),
}));
jest.mock("./scrape.js", () => ({ getAccountTransactions: jest.fn() }));
jest.mock("../utils/failureScreenshot.js", () => ({
  getFailureScreenShotPath: jest.fn(() => "failure.png"),
}));

const config: ScraperConfig = {
  accounts: [
    {
      companyId: CompanyTypes.hapoalim,
      userCode: "user",
      password: "password",
    },
  ],
  startDate: new Date("2026-01-01T00:00:00Z"),
  futureMonthsToScrape: 1,
  parallelScrapers: 1,
  additionalTransactionInformation: true,
  includeRawTransaction: true,
};

describe("scraper runtime browser lifecycle", () => {
  const browser = mock<Browser>();
  const initDomainTracking = jest.fn(async () => {});
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    browser[Symbol.asyncDispose].mockResolvedValue(undefined);
    jest.mocked(createBrowser).mockResolvedValue(browser);
    jest.mocked(createSecureBrowserContext).mockResolvedValue(mock());
    jest
      .mocked(getAccountTransactions)
      .mockResolvedValue({ success: true, accounts: [] });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("captures one timestamp at scrape start, even when accounts finish after midnight", async () => {
    jest.useFakeTimers();
    try {
      const startedAt = new Date(2026, 0, 30, 23, 59);
      jest.setSystemTime(startedAt);
      jest.mocked(getAccountTransactions).mockImplementation(async () => {
        jest.setSystemTime(new Date(2026, 0, 31, 0, 1));
        return { success: true, accounts: [] };
      });
      const results = await scrapeAccounts(
        { ...config, accounts: [config.accounts[0], config.accounts[0]] },
        initDomainTracking,
      );
      expect(results.map(({ scrapedAt }) => scrapedAt)).toEqual([
        startedAt.toISOString(),
        startedAt.toISOString(),
      ]);

      const nextResults = await scrapeAccounts(config, initDomainTracking);
      expect(nextResults[0].scrapedAt).toBe(
        new Date(2026, 0, 31, 0, 1).toISOString(),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it("requests screenshot paths using each login timing name", async () => {
    await scrapeAccounts(
      {
        ...config,
        accounts: [
          { ...config.accounts[0], scrapeId: "home" },
          { ...config.accounts[0], scrapeId: "cards" },
          config.accounts[0],
        ],
      },
      initDomainTracking,
    );
    expect(jest.mocked(getFailureScreenShotPath).mock.calls).toEqual([
      ["hapoalim · home"],
      ["hapoalim · cards"],
      ["hapoalim"],
    ]);
  });

  it("labels simultaneous accounts of one provider by their scrape ids", async () => {
    // Pin the clock: the final status appends the run's duration, so a stall
    // during the run would otherwise change the expected suffix.
    jest.useFakeTimers();
    try {
      jest
        .mocked(getAccountTransactions)
        .mockImplementation(async (_account, _options, onProgress) => {
          onProgress("hapoalim", "LOGGING_IN");
          return { success: true, accounts: [] };
        });
      const statuses: Array<string[]> = [];
      await scrapeAccounts(
        {
          ...config,
          accounts: [
            { ...config.accounts[0], scrapeId: "home" },
            { ...config.accounts[0], scrapeId: "cards" },
            config.accounts[0],
          ],
          parallelScrapers: 3,
        },
        initDomainTracking,
        async (status) => {
          statuses.push([...status]);
        },
      );
      expect(statuses[0]).toEqual(["[hapoalim · home] LOGGING_IN"]);
      expect(statuses).toContainEqual([
        "[hapoalim · home] LOGGING_IN",
        "[hapoalim · cards] LOGGING_IN",
        "[hapoalim] LOGGING_IN",
      ]);
      expect(statuses.at(-1)).toEqual([
        "[hapoalim · home] LOGGING_IN , took 0.0s",
        "[hapoalim · cards] LOGGING_IN , took 0.0s",
        "[hapoalim] LOGGING_IN , took 0.0s",
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("returns stable nonsecret login IDs with both successful and failed results", async () => {
    jest
      .mocked(getAccountTransactions)
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValueOnce({ success: true, accounts: [] });
    const timings: RunTiming[] = [];
    const results = await scrapeAccounts(
      {
        ...config,
        accounts: [
          { ...config.accounts[0], scrapeId: "shared" },
          { ...config.accounts[0], scrapeId: "shared" },
        ],
      },
      initDomainTracking,
      undefined,
      undefined,
      {
        onTiming: (timing) => {
          timings.push(timing);
        },
      },
    );
    expect(
      results.map(({ scrapeId, result }) => ({
        scrapeId,
        success: result.success,
      })),
    ).toEqual([
      { scrapeId: "shared", success: false },
      { scrapeId: "shared", success: true },
    ]);
    expect(
      timings
        .filter(({ endedAt }) => endedAt !== undefined)
        .map(({ companyId, scrapeId, name }) => ({
          companyId,
          scrapeId,
          name,
        })),
    ).toEqual([
      {
        companyId: CompanyTypes.hapoalim,
        scrapeId: "shared",
        name: "hapoalim · shared",
      },
      {
        companyId: CompanyTypes.hapoalim,
        scrapeId: "shared",
        name: "hapoalim · shared",
      },
    ]);
  });

  it("records overlapping duplicate-company accounts only when a parallel slot starts", async () => {
    let now = 1_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const gates = Array.from({ length: 3 }, () =>
      Promise.withResolvers<{ success: boolean }>(),
    );
    let next = 0;
    jest
      .mocked(getAccountTransactions)
      .mockImplementation(() => gates[next++].promise);
    const updates: RunTiming[] = [];
    const run = scrapeAccounts(
      {
        ...config,
        accounts: Array(3).fill(config.accounts[0]),
        parallelScrapers: 2,
      },
      initDomainTracking,
      undefined,
      undefined,
      {
        onTiming: (timing) => {
          updates.push(timing);
        },
      },
    );
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
    await tick();
    expect(updates).toHaveLength(2);
    expect(updates.every((timing) => timing.startedAt === 1_000)).toBe(true);

    now = 1_100;
    gates[0].resolve({ success: true });
    await tick();
    expect(
      updates.filter((timing) => timing.endedAt === undefined),
    ).toHaveLength(3);
    now = 1_200;
    gates[1].resolve({ success: false });
    await tick();
    now = 1_300;
    gates[2].resolve({ success: true });
    await run;

    const completed = updates.filter((timing) => timing.endedAt !== undefined);
    expect(new Set(completed.map(({ id }) => id)).size).toBe(3);
    expect(
      completed.map(({ startedAt, endedAt, failed }) => ({
        startedAt,
        endedAt,
        failed,
      })),
    ).toEqual([
      { startedAt: 1_000, endedAt: 1_100, failed: false },
      { startedAt: 1_000, endedAt: 1_200, failed: true },
      { startedAt: 1_100, endedAt: 1_300, failed: false },
    ]);
    expect(
      completed.every(
        ({ kind, name }) => kind === "scraper" && name === "hapoalim",
      ),
    ).toBe(true);
  });

  it("closes failed context setup intervals and never times cancelled queued accounts", async () => {
    const onTiming = jest.fn();
    jest
      .mocked(createSecureBrowserContext)
      .mockRejectedValueOnce(new Error("context failed"));
    await expect(
      scrapeAccounts(config, initDomainTracking, undefined, undefined, {
        onTiming,
      }),
    ).rejects.toThrow("context failed");
    expect(onTiming).toHaveBeenCalledTimes(2);
    expect(onTiming.mock.calls[1][0]).toMatchObject({
      id: onTiming.mock.calls[0][0].id,
      endedAt: expect.any(Number),
      failed: true,
    });

    onTiming.mockClear();
    const abort = new AbortController();
    jest.mocked(getAccountTransactions).mockImplementationOnce(async () => {
      abort.abort(new Error("cancelled"));
      return { success: false };
    });
    await expect(
      scrapeAccounts(
        { ...config, accounts: [...config.accounts, ...config.accounts] },
        initDomainTracking,
        undefined,
        undefined,
        { onTiming, signal: abort.signal },
      ),
    ).rejects.toThrow("cancelled");
    expect(onTiming).toHaveBeenCalledTimes(2);
  });

  it("passes narrow browser/OTP settings and closes the browser before returning results", async () => {
    const requestOtpCode = jest.fn();
    const results = await scrapeAccounts(
      config,
      initDomainTracking,
      undefined,
      undefined,
      {
        executablePath: "browser",
        headless: false,
        requestOtpCode,
      },
    );
    expect(results).toEqual([
      {
        companyId: "hapoalim",
        scrapedAt: expect.any(String),
        result: { success: true, accounts: [] },
      },
    ]);
    expect(createBrowser).toHaveBeenCalledWith("browser", undefined, false);
    expect(getAccountTransactions).toHaveBeenCalledWith(
      config.accounts[0],
      expect.objectContaining({
        includeRawTransaction: true,
        additionalTransactionInformation: true,
        preparePage,
      }),
      expect.any(Function),
      requestOtpCode,
    );
    expect(browser[Symbol.asyncDispose]).toHaveBeenCalledTimes(1);
    expect(createSecureBrowserContext).toHaveBeenCalledWith(
      browser,
      CompanyTypes.hapoalim,
      initDomainTracking,
    );
  });

  it("closes the browser when context setup fails", async () => {
    jest
      .mocked(createSecureBrowserContext)
      .mockRejectedValueOnce(new Error("context failed"));
    await expect(scrapeAccounts(config, initDomainTracking)).rejects.toThrow(
      "context failed",
    );
    expect(browser[Symbol.asyncDispose]).toHaveBeenCalledTimes(1);
  });

  it("closes a browser created after the worker starts shutting down", async () => {
    const abort = new AbortController();
    jest.mocked(createBrowser).mockImplementationOnce(async () => {
      abort.abort(new Error("worker stopped during startup"));
      return browser;
    });
    await expect(
      scrapeAccounts(config, initDomainTracking, undefined, undefined, {
        signal: abort.signal,
      }),
    ).rejects.toThrow("worker stopped during startup");
    expect(browser[Symbol.asyncDispose]).toHaveBeenCalledTimes(1);
    expect(getAccountTransactions).not.toHaveBeenCalled();
  });

  it("does not launch a browser for an already-cancelled run", async () => {
    const abort = new AbortController();
    abort.abort(new Error("worker already cancelled"));
    await expect(
      scrapeAccounts(config, initDomainTracking, undefined, undefined, {
        signal: abort.signal,
      }),
    ).rejects.toThrow("worker already cancelled");
    expect(createBrowser).not.toHaveBeenCalled();
  });

  it("passes cancellation to the launcher and disposes the browser once", async () => {
    const abort = new AbortController();
    jest.mocked(getAccountTransactions).mockImplementationOnce(async () => {
      abort.abort(new Error("worker cancelled"));
      return { success: false };
    });
    await expect(
      scrapeAccounts(config, initDomainTracking, undefined, undefined, {
        signal: abort.signal,
      }),
    ).rejects.toThrow("worker cancelled");
    expect(createBrowser).toHaveBeenCalledWith(
      undefined,
      abort.signal,
      undefined,
    );
    expect(browser[Symbol.asyncDispose]).toHaveBeenCalledTimes(1);
  });

  it("does not abort the caller's signal on success", async () => {
    const abort = new AbortController();
    await scrapeAccounts(config, initDomainTracking, undefined, undefined, {
      signal: abort.signal,
    });
    expect(abort.signal.aborted).toBe(false);
  });

  it("does not start queued accounts after cancellation", async () => {
    const abort = new AbortController();
    jest.mocked(getAccountTransactions).mockImplementationOnce(async () => {
      abort.abort(new Error("worker cancelled"));
      return { success: false };
    });

    await expect(
      scrapeAccounts(
        { ...config, accounts: [...config.accounts, ...config.accounts] },
        initDomainTracking,
        undefined,
        undefined,
        { signal: abort.signal },
      ),
    ).rejects.toThrow("worker cancelled");

    expect(createSecureBrowserContext).toHaveBeenCalledTimes(1);
    expect(getAccountTransactions).toHaveBeenCalledTimes(1);
    expect(browser[Symbol.asyncDispose]).toHaveBeenCalledTimes(1);
  });

  it("awaits browser disposal before completing a cancelled scrape", async () => {
    const abort = new AbortController();
    const started = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    browser[Symbol.asyncDispose].mockReturnValueOnce(closing.promise);
    jest.mocked(getAccountTransactions).mockImplementationOnce(async () => {
      abort.abort(new Error("worker cancelled"));
      started.resolve();
      return { success: false };
    });
    const run = scrapeAccounts(
      config,
      initDomainTracking,
      undefined,
      undefined,
      {
        signal: abort.signal,
      },
    );
    const completed = jest.fn();
    void run.then(completed, completed);
    await started.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(browser[Symbol.asyncDispose]).toHaveBeenCalledTimes(1);
    expect(completed).not.toHaveBeenCalled();
    closing.resolve();
    await expect(run).rejects.toThrow("worker cancelled");
    expect(browser[Symbol.asyncDispose]).toHaveBeenCalledTimes(1);
  });

  it("reports disposal failure after cancellation and scraping unwind", async () => {
    const abort = new AbortController();
    const started = Promise.withResolvers<void>();
    const finished =
      Promise.withResolvers<
        Awaited<ReturnType<typeof getAccountTransactions>>
      >();
    const failure = new Error("early browser close failed");
    const onError = jest.fn(async () => {});
    browser[Symbol.asyncDispose].mockRejectedValueOnce(failure);
    jest.mocked(getAccountTransactions).mockImplementationOnce(async () => {
      abort.abort(new Error("worker cancelled"));
      started.resolve();
      return finished.promise;
    });
    const run = scrapeAccounts(config, initDomainTracking, undefined, onError, {
      signal: abort.signal,
    });
    const rejected = expect(run).rejects.toThrow("worker cancelled");
    await started.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(browser[Symbol.asyncDispose]).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    finished.resolve({ success: false });
    await rejected;
    expect(onError).toHaveBeenCalledWith(failure, "browser.close");
    expect(browser[Symbol.asyncDispose]).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "preserves the scrape outcome when reporting a close failure also fails (scrape failed: %s)",
    async (scrapeFailed) => {
      const scrapeError = new Error("context failed");
      const closeError = new Error("close failed");
      browser[Symbol.asyncDispose].mockRejectedValueOnce(closeError);
      if (scrapeFailed) {
        jest
          .mocked(createSecureBrowserContext)
          .mockRejectedValueOnce(scrapeError);
      }
      const onError = jest.fn().mockRejectedValue(new Error("report failed"));
      const run = scrapeAccounts(
        config,
        initDomainTracking,
        undefined,
        onError,
      );

      if (scrapeFailed) {
        await expect(run).rejects.toBe(scrapeError);
      } else {
        await expect(run).resolves.toHaveLength(1);
      }
      expect(onError).toHaveBeenCalledWith(closeError, "browser.close");
      expect(browser[Symbol.asyncDispose]).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    "bounds a stalled close-warning callback without changing the scrape outcome (scrape failed: %s)",
    async (scrapeFailed) => {
      const deadline = new AbortController();
      const timeout = jest
        .spyOn(AbortSignal, "timeout")
        .mockReturnValue(deadline.signal);
      const reporting = Promise.withResolvers<void>();
      const scrapeError = new Error("context failed");
      browser[Symbol.asyncDispose].mockRejectedValueOnce(
        new Error("close failed"),
      );
      if (scrapeFailed) {
        jest
          .mocked(createSecureBrowserContext)
          .mockRejectedValueOnce(scrapeError);
      }
      const onError = jest.fn(() => {
        reporting.resolve();
        return new Promise<void>(() => {});
      });
      const run = scrapeAccounts(
        config,
        initDomainTracking,
        undefined,
        onError,
      );
      const outcome = scrapeFailed
        ? expect(run).rejects.toBe(scrapeError)
        : expect(run).resolves.toHaveLength(1);
      await reporting.promise;
      deadline.abort(new Error("warning deadline"));

      await outcome;
      expect(timeout).toHaveBeenCalledWith(3_000);
      expect(browser[Symbol.asyncDispose]).toHaveBeenCalledTimes(1);
    },
  );

  it("reports close failures while preserving results", async () => {
    browser[Symbol.asyncDispose].mockRejectedValueOnce(
      new Error("close failed"),
    );
    const onError = jest.fn();
    await expect(
      scrapeAccounts(config, initDomainTracking, undefined, onError),
    ).resolves.toHaveLength(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "close failed" }),
      "browser.close",
    );
  });
});
