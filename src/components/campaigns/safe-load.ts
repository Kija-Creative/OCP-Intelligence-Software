import "server-only";
import { unstable_rethrow } from "next/navigation";
import { logger } from "@/lib/logging/logger";

/**
 * Loads page data and returns null on failure so the page can show an error state instead of crashing.
 * Next.js control-flow errors (redirect, notFound, dynamic-rendering signals) are re-thrown untouched.
 * Only the error message is logged: never row data.
 */
export async function safeLoad<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    unstable_rethrow(e);
    logger.error(`${label} failed to load`, { error: e instanceof Error ? e.message : String(e) });
    return null;
  }
}
