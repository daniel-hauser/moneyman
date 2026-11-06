import { sendJSON } from "../notifier.js";
import type { TransactionRow, TransactionStorage } from "../../types.js";
import { createSaveStats } from "../saveStats.js";
import { systemName, type MoneymanConfig } from "../../config.js";
import { spanEvent } from "../../utils/telemetry.js";

export class TelegramStorage implements TransactionStorage {
  readonly supportsPendingTransactions = true;
  constructor(private config: MoneymanConfig) {}

  canSave() {
    // First check if telegram notifications are configured (required for sending)
    const hasTelegramNotifications = Boolean(
      this.config.options.notifications.telegram?.chatId,
    );
    if (!hasTelegramNotifications) {
      return false;
    }

    // If storage.telegram is explicitly configured, use that setting
    if (this.config.storage.telegram !== undefined) {
      return this.config.storage.telegram.enabled;
    }

    // For backward compatibility, default to true if telegram notifications are configured
    return true;
  }

  async saveTransactions(
    transactions: Array<TransactionRow>,
    onProgress: (status: string) => Promise<void>,
  ) {
    await onProgress("Preparing JSON data");
    const stats = createSaveStats("TelegramStorage", undefined, transactions, {
      added: transactions.length,
      pending: 0,
    });
    spanEvent("storage.send");
    await sendJSON(
      {
        metadata: {
          ...stats,
          scrapedBy: systemName,
          scrapedAt: transactions[0]?.scrapedAt,
        },
        transactions,
      },
      `transactions.txt`,
    );

    return stats;
  }
}
