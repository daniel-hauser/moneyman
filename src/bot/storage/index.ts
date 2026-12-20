import { parallel } from "async";
import {
  AccountScrapeResult,
  TransactionRow,
  TransactionStorage,
  SaveContext,
  RunTiming,
} from "../../types.js";
import { randomUUID } from "node:crypto";
import { createLogger } from "../../utils/logger.js";
import { sendError } from "../notifier.js";
import type { RunReport, Step } from "../runReport.js";
import { ActualBudgetStorage } from "./actual.js";
import { AzureDataExplorerStorage } from "./azure-data-explorer.js";
import { BuxferStorage } from "./buxfer.js";
import { LocalJsonStorage } from "./json.js";
import { GoogleSheetsStorage } from "./sheets.js";
import {
  nonPendingTransactions,
  transactionHash,
  transactionUniqueId,
} from "./utils.js";
import { WebPostStorage } from "./web-post.js";
import { TelegramStorage } from "./telegram.js";
import { YNABStorage } from "./ynab.js";
import { SqlStorage } from "./sql.js";
import { MoneymanDashStorage } from "./moneyman.js";
import { formatUnknownError } from "../../utils/utils.js";
import type { MoneymanConfig } from "../../config.js";
import { SpanStatusCode } from "@opentelemetry/api";
import { spanEvent } from "../../utils/telemetry.js";

const baseLogger = createLogger("storage");

export function createStorages(config: MoneymanConfig): TransactionStorage[] {
  return [
    new LocalJsonStorage(config),
    new GoogleSheetsStorage(config),
    new AzureDataExplorerStorage(config),
    new YNABStorage(config),
    new BuxferStorage(config),
    new WebPostStorage(config),
    new TelegramStorage(config),
    new ActualBudgetStorage(config),
    new SqlStorage(config),
    new MoneymanDashStorage(config),
  ].filter((s) => s.canSave());
}

export async function saveResults(
  results: Array<AccountScrapeResult>,
  report: RunReport,
  storages: readonly TransactionStorage[],
) {
  if (storages.length === 0) {
    spanEvent("storage.skipped", { reason: "no storages" });
    report.notices.push("No storages found, skipping save");
    return;
  }

  const txns = resultsToTransactions(results);
  if (txns.length === 0) {
    spanEvent("storage.skipped", { reason: "no transactions" });
    report.notices.push("No transactions found, skipping save");
    return;
  }
  const nonPendingTxns = nonPendingTransactions(txns);

  // Build context with per-account scraping results
  const context: SaveContext = {
    accountResults: results.map((r) => ({
      companyId: r.companyId,
      success: r.result.success,
      errorType: r.result.errorType,
      errorMessage: r.result.errorMessage,
      accountCount: r.result.accounts?.length ?? 0,
      txnCount:
        r.result.accounts?.reduce((sum, a) => sum + a.txns.length, 0) ?? 0,
    })),
  };

  await parallel(
    storages.map((storage: TransactionStorage) => async () => {
      const storageTxns =
        storage.supportsPendingTransactions === true ? txns : nonPendingTxns;
      const skippedPending = txns.length - storageTxns.length;
      const { name } = storage.constructor;
      const logger = baseLogger.extend(name);
      const steps: Array<Step> = [];
      report.timings ??= [];
      const timings = report.timings;
      timings.push({
        id: `storage-${randomUUID()}`,
        kind: "storage",
        name,
        startedAt: Date.now(),
      });
      const timing = timings[timings.length - 1];
      let activeStep: RunTiming | undefined;
      let stepStart = performance.now();
      const endStep = () => {
        const now = performance.now();
        if (steps.length) steps[steps.length - 1].durationMs = now - stepStart;
        if (activeStep) {
          activeStep.endedAt = Date.now();
          if (timing.failed) activeStep.failed = true;
          activeStep = undefined;
        }
        stepStart = now;
      };

      return baseLogger.span(
        {
          name: "save",
          attributes: {
            "storage.name": name,
            "transaction.count": storageTxns.length,
          },
        },
        async (span) => {
          try {
            report.storages[name] = { state: "saving", steps: [] };
            const start = performance.now();
            const stats = await storage.saveTransactions(
              storageTxns,
              async (step) => {
                endStep();
                steps.push({ name: step });
                timings.push({
                  id: `step-${randomUUID()}`,
                  parentId: timing.id,
                  kind: "step",
                  name: step,
                  startedAt: Date.now(),
                });
                activeStep = timings[timings.length - 1];
                spanEvent("storage.progress", { step }, span);
                report.storages[name] = {
                  state: "saving",
                  steps: [...steps],
                };
              },
              context,
            );
            stats.total += skippedPending;
            stats.pending += skippedPending;
            const durationMs = performance.now() - start;
            endStep();
            span.setAttributes({
              "transaction.added": stats.added,
              "transaction.existing": stats.existing,
              "transaction.pending": stats.pending,
              "transaction.other_skipped": stats.otherSkipped,
            });
            report.storages[name] = {
              state: "done",
              stats,
              durationMs,
              steps,
            };
          } catch (e) {
            span.setStatus({ code: SpanStatusCode.ERROR });
            span.recordException(e instanceof Error ? e : String(e));
            timing.failed = true;
            logger(`error saving transactions`, e);
            const message = formatUnknownError(e);
            report.storages[name] = { state: "error", message };
          } finally {
            if (activeStep) endStep();
            timing.endedAt = Date.now();
          }
        },
      );
    }),
  );
}

function resultsToTransactions(
  results: Array<AccountScrapeResult>,
): Array<TransactionRow> {
  const txns: Array<TransactionRow> = [];

  for (let { result, companyId, scrapedAt } of results) {
    if (result.success) {
      for (let account of result.accounts ?? []) {
        for (let tx of account.txns) {
          try {
            txns.push({
              ...tx,
              scrapedAt,
              account: account.accountNumber,
              companyId,
              hash: transactionHash(tx, companyId, account.accountNumber),
              uniqueId: transactionUniqueId(
                tx,
                companyId,
                account.accountNumber,
              ),
            });
          } catch (error) {
            // Skip transactions that fail hash generation and report the error
            // Note: The full transaction object is intentionally included for debugging
            // purposes as requested in the issue. This is sent via Telegram to help
            // diagnose malformed transactions.
            sendError(
              error,
              `Failed to process transaction for ${companyId} account ${account.accountNumber}:\n${JSON.stringify(tx, null, 2)}`,
            );
          }
        }
      }
    }
  }

  return txns;
}
