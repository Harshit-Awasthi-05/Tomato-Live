import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { AppError, ERROR_CODES } from '../../common/errors.js';
import { checkSupportRateLimit } from '../../common/rate-limit.js';
import { pool as defaultPool } from '../../db/pg.js';
import { redis as defaultRedis } from '../../db/redis.js';
import { getRiderLastPosition } from '../riders/riders.service.js';
import { calculateEtaSeconds } from '../tracking/eta.js';
import {
  answerMentionsWrongStatus,
  buildTemplateAnswer,
  classifyDelayReason,
  type DelayReason,
} from './support.delay.js';
import { runGeminiSupportLoop, type GeminiCaller } from './support.llm.js';
import {
  findLatestSupportOrderForCustomer,
  findSupportOrderById,
  findUnfinishedOrdersForDelays,
  type SupportOrderRow,
} from './support.repo.js';

export interface SupportDeps {
  pool?: Pool;
  redis?: Redis;
  nowMs?: () => number;
  llmApiKey?: string;
  llmModel?: string;
  geminiCaller?: GeminiCaller;
  overallDeadlineMs?: number;
  rateLimitMax?: number;
  adminDelaysLimit?: number;
}

export interface AskSupportResult {
  answer: string;
  order_id: string;
  status: SupportOrderRow['status'];
  delay_reason: DelayReason;
}

function isoOrNull(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

export async function askSupport(
  customerId: string,
  input: { question: string; order_id?: string | undefined },
  deps: SupportDeps = {},
): Promise<AskSupportResult> {
  const targetPool = deps.pool ?? defaultPool;
  const redisClient = deps.redis ?? defaultRedis;
  const nowMsFn = deps.nowMs ?? Date.now;

  await checkSupportRateLimit(customerId, redisClient, deps.rateLimitMax);

  let order: SupportOrderRow | null;
  if (input.order_id) {
    order = await findSupportOrderById(input.order_id, targetPool);
    if (!order) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
    }
    if (order.customer_id !== customerId) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'You do not have access to this order',
      );
    }
  } else {
    order = await findLatestSupportOrderForCustomer(customerId, targetPool);
    if (!order) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
    }
  }

  const nowMs = nowMsFn();
  let riderPos = null;
  if (order.rider_id) {
    riderPos = await getRiderLastPosition(order.rider_id, {
      redis: redisClient,
      nowMs: () => nowMs,
    });
  }

  const riderLastSeenMs = riderPos ? nowMs - riderPos.ageMs : null;
  const etaSeconds = calculateEtaSeconds({
    status: order.status,
    acceptedAt: order.accepted_at,
    restaurant: { lat: order.restaurant_lat, lng: order.restaurant_lng },
    drop: { lat: order.drop_lat, lng: order.drop_lng },
    riderPosition: riderPos
      ? { lat: riderPos.lat, lng: riderPos.lng, stale: riderPos.stale }
      : null,
    nowMs,
  });

  const delayClassification = classifyDelayReason(order, riderLastSeenMs, nowMs);

  const templateAnswer = buildTemplateAnswer({
    status: order.status,
    payment_status: order.payment_status,
    delay_reason: delayClassification.delay_reason,
    eta_seconds: etaSeconds,
    has_rider: order.rider_id !== null,
  });

  const rawApiKey = 'llmApiKey' in deps ? deps.llmApiKey : process.env.LLM_API_KEY;
  const apiKey = rawApiKey?.trim();
  const model =
    (deps.llmModel ?? process.env.LLM_MODEL)?.trim() || 'gemini-3.5-flash-lite';

  if (!apiKey) {
    console.info(
      JSON.stringify({
        event: 'support_ask',
        order_id: order.id,
        model,
        tool_rounds: 0,
        call_durations_ms: [],
        used_template: true,
        fallback_reason: 'missing_key',
      }),
    );
    return {
      answer: templateAnswer,
      order_id: order.id,
      status: order.status,
      delay_reason: delayClassification.delay_reason,
    };
  }

  const executeTool = async (name: string): Promise<Record<string, unknown>> => {
    switch (name) {
      case 'get_order_status':
        return {
          order_id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          timestamps: {
            created_at: order.created_at.toISOString(),
            paid_at: isoOrNull(order.paid_at),
            accepted_at: isoOrNull(order.accepted_at),
            ready_at: isoOrNull(order.ready_at),
            assigned_at: isoOrNull(order.assigned_at),
            picked_up_at: isoOrNull(order.picked_up_at),
            delivered_at: isoOrNull(order.delivered_at),
            cancelled_at: isoOrNull(order.cancelled_at),
          },
        };
      case 'get_rider_location':
        return {
          assigned: order.rider_id !== null,
          lat: riderPos?.lat ?? null,
          lng: riderPos?.lng ?? null,
          age_seconds: riderPos ? Math.floor(riderPos.ageMs / 1000) : null,
          stale: riderPos?.stale ?? null,
          eta_seconds: etaSeconds,
        };
      case 'get_delay_reason':
        return {
          delay_reason: delayClassification.delay_reason,
          facts: delayClassification.facts,
        };
      default:
        return { error: 'Unknown tool' };
    }
  };

  const outcome = await runGeminiSupportLoop({
    question: input.question,
    model,
    apiKey,
    executeTool,
    caller: deps.geminiCaller,
    nowMs: nowMsFn,
    overallDeadlineMs: deps.overallDeadlineMs,
  });

  let fallbackReason: string = 'none';
  let usedTemplate = false;
  if (!outcome.text) {
    usedTemplate = true;
    fallbackReason = outcome.failureReason ?? 'empty_text';
  } else if (outcome.calledTools.size === 0) {
    usedTemplate = true;
    fallbackReason = 'no_tools_called';
  } else if (answerMentionsWrongStatus(outcome.text, order.status)) {
    usedTemplate = true;
    fallbackReason = 'wrong_status_mentioned';
  }

  console.info(
    JSON.stringify({
      event: 'support_ask',
      order_id: order.id,
      model,
      tool_rounds: outcome.toolRounds,
      call_durations_ms: outcome.callDurationsMs,
      used_template: usedTemplate,
      fallback_reason: fallbackReason,
      ...(outcome.httpStatus !== undefined
        ? { http_status: outcome.httpStatus }
        : {}),
      ...(outcome.errorType !== undefined
        ? { error_type: outcome.errorType }
        : {}),
    }),
  );

  const safeAnswer = usedTemplate ? templateAnswer : outcome.text!;

  return {
    answer: safeAnswer,
    order_id: order.id,
    status: order.status,
    delay_reason: delayClassification.delay_reason,
  };
}

export interface AdminDelayItem {
  order_id: string;
  status: SupportOrderRow['status'];
  payment_status: SupportOrderRow['payment_status'];
  delay_reason: DelayReason;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  created_at: string;
  facts: {
    elapsed_seconds: number | null;
    threshold_seconds: number | null;
    rider_last_seen_age_seconds: number | null;
  };
}

const ADMIN_DELAYS_LIMIT = 500;

export async function listAdminDelays(
  deps: SupportDeps = {},
): Promise<{ delays: AdminDelayItem[]; truncated: boolean }> {
  const targetPool = deps.pool ?? defaultPool;
  const redisClient = deps.redis ?? defaultRedis;
  const nowMs = (deps.nowMs ?? Date.now)();
  const limit = deps.adminDelaysLimit ?? ADMIN_DELAYS_LIMIT;

  const fetchedRows = await findUnfinishedOrdersForDelays(limit, targetPool);
  const truncated = fetchedRows.length > limit;
  const orders = truncated ? fetchedRows.slice(0, limit) : fetchedRows;

  const riderIds = Array.from(
    new Set(
      orders
        .map((o) => o.rider_id)
        .filter((id): id is string => id !== null),
    ),
  );

  const lastSeenMap = new Map<string, number | null>();
  if (riderIds.length > 0) {
    // Single Redis call for all assigned riders' last-seen timestamps.
    const scores = await redisClient.zmscore('riders:lastseen', ...riderIds);
    for (let i = 0; i < riderIds.length; i++) {
      const id = riderIds[i];
      const raw = scores[i];
      if (!id) continue;
      if (raw === null || raw === undefined) {
        lastSeenMap.set(id, null);
      } else {
        const parsed = Number(raw);
        lastSeenMap.set(id, Number.isFinite(parsed) ? parsed : null);
      }
    }
  }

  const delays: AdminDelayItem[] = [];
  for (const order of orders) {
    const lastSeenMs =
      order.rider_id !== null ? (lastSeenMap.get(order.rider_id) ?? null) : null;
    const classification = classifyDelayReason(order, lastSeenMs, nowMs);
    if (classification.delay_reason !== 'NOT_DELAYED') {
      delays.push({
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        delay_reason: classification.delay_reason,
        customer_id: order.customer_id,
        restaurant_id: order.restaurant_id,
        rider_id: order.rider_id,
        created_at: order.created_at.toISOString(),
        facts: classification.facts,
      });
    }
  }

  return { delays, truncated };
}
