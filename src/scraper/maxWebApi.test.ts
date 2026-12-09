/**
 * @jest-environment jsdom
 * @jest-environment-options {"url": "https://onlinelcapi.max.co.il/api/registered/clientcontext"}
 */
import { CompanyTypes, createScraper } from "israeli-bank-scrapers";
import { BaseScraperWithBrowser } from "israeli-bank-scrapers/lib/scrapers/base-scraper-with-browser.js";
import { ScraperErrorTypes } from "israeli-bank-scrapers/lib/scrapers/errors.js";
import { mock, mockDeep } from "jest-mock-extended";
import type { BrowserContext, HTTPResponse, Page } from "puppeteer";
import { randomUUID } from "node:crypto";

jest.mock("puppeteer", () => ({}));

const credentials = {
  username: "invented-user",
  password: "invented-password",
};
const fetchMock = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();

function response(
  status: number,
  body?: unknown,
  headerValues: Record<string, string> = {},
) {
  const headers = mock<Headers>();
  headers.get.mockImplementation((name) => {
    if (name.toLowerCase() === "content-type")
      return headerValues[name] ?? "application/json";
    return headerValues[name] ?? null;
  });
  const result = mock<Response>({
    headers,
    status,
    ok: status >= 200 && status < 300,
  });
  result.json.mockResolvedValue(body);
  return result;
}

async function setup() {
  const page = mockDeep<Page>();
  const context = mockDeep<BrowserContext>();
  const navigation = mock<HTTPResponse>();
  navigation.ok.mockReturnValue(true);
  page.goto.mockResolvedValue(navigation);
  context.newPage.mockResolvedValue(page);
  page.evaluate.mockImplementation(async (fn, ...args) => {
    if (typeof fn !== "function") throw new Error("Expected page function");
    return Reflect.apply(fn, undefined, args);
  });
  const preparePage = jest.fn();
  const scraper = createScraper({
    companyId: CompanyTypes.max,
    startDate: new Date("2026-01-01"),
    // Safe to remove when israeli-bank-scrapers upgrades to puppeteer 25+
    browserContext: context as any,
    preparePage,
  });
  if (!(scraper instanceof BaseScraperWithBrowser))
    throw new Error("Expected Max browser scraper");
  await scraper.initialize();
  expect(preparePage).toHaveBeenCalledWith(page);
  return { scraper, page };
}

describe("Max website API login", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    globalThis.fetch = fetchMock;
    Object.defineProperty(crypto, "randomUUID", {
      configurable: true,
      value: randomUUID,
    });
    document.cookie = "OnlineLC-XSRF-TOKEN=invented%2Bxsrf";
    document.body.innerHTML = "";
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify({
      ReturnCode: 0,
      Result: { IsAuthenticated: false, Version: "invented-version" },
    });
    document.body.append(pre);
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        response(204, undefined, { Token: "invented-token" }),
      )
      .mockResolvedValueOnce(
        response(200, {
          ReturnCode: 0,
          Result: { LoginStatus: 0, LoginCode: 0 },
        }),
      );
  });

  it("uses the existing browser cookie session and API headers without filling a web form", async () => {
    const { scraper, page } = await setup();
    await expect(scraper.login(credentials)).resolves.toEqual({
      success: true,
    });

    expect(page.waitForSelector).not.toHaveBeenCalled();
    expect(page.click).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [reset, login] = fetchMock.mock.calls;
    expect(reset[0]).toBe("https://onlinelcapi.max.co.il/api/login/logoff");
    expect(JSON.parse(String(reset[1]?.body))).toEqual({ logoff: true });
    expect(login[0]).toBe("https://onlinelcapi.max.co.il/api/login/login");
    expect(JSON.parse(String(login[1]?.body))).toEqual({
      ...credentials,
      id: null,
    });
    expect(login[1]).toEqual(
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        redirect: "error",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-OnlineLC-XSRF-TOKEN": "invented%2Bxsrf",
          Authorization: "Bearer invented-token",
          SID: expect.any(String),
          CID: expect.any(String),
          CAV: "invented-version",
        }),
      }),
    );
  });

  it.each([
    ["failed credentials", 0, 4],
    ["failed envelope", 1, 0],
    ["additional verification", 0, 2],
  ])(
    "does not accept HTTP 200 with %s or trigger another request",
    async (_, code, status) => {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(response(204)).mockResolvedValueOnce(
        response(200, {
          ReturnCode: code,
          Result: { LoginStatus: status },
        }),
      );
      const { scraper } = await setup();
      await expect(scraper.login(credentials)).resolves.toEqual(
        expect.objectContaining({ success: false }),
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it("preserves the password-expired result", async () => {
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(response(204))
      .mockResolvedValueOnce(
        response(200, { ReturnCode: 0, Result: { LoginStatus: 1 } }),
      );
    const { scraper } = await setup();
    await expect(scraper.login(credentials)).resolves.toEqual({
      success: false,
      errorType: ScraperErrorTypes.ChangePassword,
    });
  });

  it("rejects a challenge bootstrap before submitting credentials", async () => {
    document.body.innerHTML = "<h1>Radware Captcha Page</h1>";
    const { scraper } = await setup();
    await expect(scraper.login(credentials)).rejects.toThrow(
      "bootstrap is unavailable or blocked",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an HTTP-200 HTML challenge after login without retrying", async () => {
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(response(204))
      .mockResolvedValueOnce(
        response(200, undefined, { "Content-Type": "text/html" }),
      );
    const { scraper } = await setup();
    await expect(scraper.login(credentials)).rejects.toThrow(
      "non-JSON response or challenge",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
