import { resolveTrackedAccount } from './account-registry.js';
import { writeAccountReplyBundle, readAccountReplyState } from './account-reply-store.js';
import { readJsonLines } from './fs.js';
import {
  fetchConversationContext,
  resolveConversationTarget,
} from './graphql-conversation.js';
import { twitterAccountTimelineCachePath } from './paths.js';
import type { AccountTimelineRecord, FeedConversationBundle } from './types.js';
import type { XSessionOptions } from './x-graphql.js';
import { XRequestError, resolveXSessionAuth } from './x-graphql.js';

export interface AccountRepliesSyncOptions extends XSessionOptions {
  /** How many recent tweets to process (default 50). */
  limit?: number;
  /** Max replies to fetch per tweet (default 100). */
  maxReplies?: number;
  /** Max API pages to fetch per conversation (default 3). */
  maxPages?: number;
}

export interface AccountRepliesSyncResult {
  handle: string;
  userId: string;
  /** Total tweets loaded from the timeline. */
  requested: number;
  /** Tweets with replyCount > 0 that we attempted. */
  processed: number;
  /** Tweets where replies were successfully stored. */
  stored: number;
  /** Tweets skipped because already fetched. */
  skipped: number;
  /** Tweets whose conversation was unavailable. */
  unavailable: number;
  /** Tweets that failed with a non-retryable error. */
  errors: number;
  /** Total reply count across all newly stored bundles. */
  totalReplies: number;
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch and persist conversation replies for the most recent tweets
 * of a tracked X account.
 */
export async function syncAccountReplies(
  handle: string,
  options: AccountRepliesSyncOptions = {},
): Promise<AccountRepliesSyncResult> {
  const limit = options.limit ?? 50;
  const maxReplies = options.maxReplies ?? 100;
  const maxPages = options.maxPages ?? 3;

  // 1. Resolve the tracked account
  const account = await resolveTrackedAccount(handle);
  if (!account) {
    throw new Error(
      `No local archive found for ${handle}. Run: ft accounts sync ${handle}`,
    );
  }
  const { userId, currentHandle } = account;

  // 2. Read the timeline
  const timelinePath = twitterAccountTimelineCachePath(userId);
  const allRecords = await readJsonLines<AccountTimelineRecord>(timelinePath);
  if (allRecords.length === 0) {
    return {
      handle: currentHandle,
      userId,
      requested: 0,
      processed: 0,
      stored: 0,
      skipped: 0,
      unavailable: 0,
      errors: 0,
      totalReplies: 0,
    };
  }

  // Timeline is newest-first. Take the most recent `limit` entries.
  const recent = allRecords.slice(0, limit);

  // 3. Filter to tweets that actually have replies
  const withReplies = recent.filter(
    (r) => (r.engagement?.replyCount ?? 0) > 0,
  );

  // 4. Load existing state to skip already-fetched tweets
  const state = await readAccountReplyState(userId);

  const pending = withReplies.filter((record) => {
    const rootId = String(record.tweetId || record.id);
    const existing = state.records[rootId];
    // Re-fetch 'unavailable' in case the tweet became available
    if (existing && existing.outcome !== 'unavailable') {
      return false;
    }
    return true;
  });

  let stored = 0;
  let skipped = 0;
  let unavailable = 0;
  let errors = 0;
  let totalReplies = 0;

  const alreadyDone = withReplies.length - pending.length;

  // 5. Process each pending tweet
  for (const record of pending) {
    const target = resolveConversationTarget(
      record as Parameters<typeof resolveConversationTarget>[0],
    );

    if (!target) {
      skipped++;
      continue;
    }

    try {
      const bundle = await fetchWithRetry(record, options, maxReplies, maxPages);
      await writeAccountReplyBundle(userId, bundle);

      if (bundle.outcome === 'unavailable') {
        unavailable++;
      } else {
        stored++;
        totalReplies += bundle.replies.length;
      }
    } catch (err) {
      // Non-retryable error — log and continue
      console.error(
        `  ⚠ ${record.tweetId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      errors++;
    }
  }

  return {
    handle: currentHandle,
    userId,
    requested: recent.length,
    processed: stored + unavailable + errors,
    stored,
    skipped: skipped + alreadyDone,
    unavailable,
    errors,
    totalReplies,
  };
}

/**
 * Call fetchConversationContext with one retry on auth failure
 * and exponential backoff on rate limits.
 */
async function fetchWithRetry(
  record: AccountTimelineRecord,
  options: XSessionOptions,
  maxReplies: number,
  maxPages: number,
): Promise<FeedConversationBundle> {
  let lastSessionOptions = options;
  let rateLimitCount = 0;

  for (;;) {
    try {
      return await fetchConversationContext(record as any, {
        ...lastSessionOptions,
        maxReplies,
        maxPages,
      });
    } catch (err) {
      if (!(err instanceof XRequestError)) throw err;

      // Auth failure — re-resolve session and retry once
      if (err.kind === 'auth') {
        // If we already passed explicit cookies, re-resolving won't help
        if (lastSessionOptions.csrfToken && lastSessionOptions.cookieHeader) {
          throw err;
        }
        const fresh = resolveXSessionAuth(options);
        lastSessionOptions = {
          ...lastSessionOptions,
          csrfToken: fresh.csrfToken,
          cookieHeader: fresh.cookieHeader,
        };
        await sleep(2000);
        try {
          return await fetchConversationContext(record as any, {
            ...lastSessionOptions,
            maxReplies,
            maxPages,
          });
        } catch (retryErr) {
          throw retryErr;
        }
      }

      // Rate limit — exponential backoff
      if (err.kind === 'rate_limit') {
        rateLimitCount++;
        const delay = Math.min(1000 * Math.pow(2, Math.min(rateLimitCount, 5)), 32000);
        console.error(`  ↻ rate limited, waiting ${Math.round(delay / 1000)}s...`);
        await sleep(delay);
        // Re-resolve session in case rate limit is tied to session
        if (!lastSessionOptions.csrfToken) {
          const fresh = resolveXSessionAuth(options);
          lastSessionOptions = {
            ...lastSessionOptions,
            csrfToken: fresh.csrfToken,
            cookieHeader: fresh.cookieHeader,
          };
        }
        continue;
      }

      throw err;
    }
  }
}
