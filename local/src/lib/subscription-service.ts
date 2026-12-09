import { randomBytes, randomUUID } from "node:crypto";
import { d1Value, getD1Database, writeD1Subscription } from "./d1";
import { generateClashYaml } from "@subboost/core/generator";
import { buildGenerateOptionsFromConfig, getEffectiveTestOptions } from "@subboost/core/subscription/config-utils";
import { buildProxyProvidersFromConfig } from "@subboost/core/subscription/proxy-providers";
import type { SubscriptionResponseInfo } from "@subboost/core/subscription/subscription-response-info";
import type { ParsedNode } from "@subboost/core/types/node";
import {
  buildDuplicateSubscriptionInput,
  buildManualRefreshFailureResponse,
  buildManualRefreshSuccessResponseBody,
  createResetSubscriptionAutoUpdateState,
  normalizeSubscriptionConfigForPersistence,
  normalizeSubscriptionInfoForPersistence,
  normalizeSubscriptionName,
  normalizeSubscriptionUrlList,
  prepareRefreshCacheResult,
  refreshNodeSnapshot,
  serializeSubscriptionDetailData,
  serializeSubscriptionSummaryData,
  validateSubscriptionNodeList,
  type SavedSource,
  type RefreshNodeSnapshotResult,
} from "@subboost/server-core/subscription";
import { decryptJson, decryptJsonObject, encryptJson } from "./crypto";
import { getAppUrl } from "./env";
import { prisma } from "./prisma";
import { fetchSourceUserInfoHeadersDirect, importSourceUrlDirect } from "./source-import";
import { normalizeLocalAutoUpdateIntervalSeconds } from "./auto-update-policy";

export const MAX_NODES_PER_SUBSCRIPTION = 10000;
export const CACHE_TTL_SECONDS = 3600;

export type SubscriptionRow = {
  id: string;
  ownerId: string;
  name: string;
  token: string;
  isPrimary: boolean;
  encryptedUrls: string;
  encryptedNodes: string;
  encryptedConfig: string;
  encryptedSubscriptionInfo: string | null;
  autoUpdateInterval: number | null;
  cacheExpiresAt: Date | null;
  lastAccessedAt: Date | null;
  lastUpdatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  autoUpdateState?: {
    externalFailureCount: number;
    failureSourceState: string | null;
    lastFailedAt: Date | null;
    lastAttemptedAt: Date | null;
    nodeQuotaFailureCount: number;
    lastNodeQuotaExceededAt: Date | null;
    lastNodeQuotaActual: number | null;
    lastNodeQuotaLimit: number | null;
    disabledAt: Date | null;
    disabledReason: string | null;
    disabledPreviousInterval: number | null;
  } | null;
};

export type SubscriptionSummary = {
  id: string;
  name: string;
  token: string;
  subscriptionUrl: string;
  nodeCount: number;
  sourceCount: number;
  yamlUrl: string;
  isPrimary: boolean;
  autoUpdateInterval: number | null;
  smartNodeMatchingEnabled: boolean;
  cacheExpiresAt: string | null;
  lastAccessedAt: string | null;
  lastUpdatedAt: string | null;
  createdAt: string;
  updatedAt: string;
  autoUpdateState: {
    externalFailureCount: number;
    lastFailedAt: string | null;
    lastAttemptedAt: string | null;
    nodeQuotaFailureCount: number;
    lastNodeQuotaExceededAt: string | null;
    lastNodeQuotaActual: number | null;
    lastNodeQuotaLimit: number | null;
    disabledAt: string | null;
    disabledReason: string | null;
    disabledPreviousInterval: number | null;
  };
};

export type SubscriptionDetail = SubscriptionSummary & {
  urls: string[];
  nodes: ParsedNode[];
  config: Record<string, unknown>;
  subscriptionInfo: Record<string, unknown>;
};

export type GeneratedSubscriptionYaml = {
  yaml: string;
  name: string;
  subscriptionInfo: SubscriptionResponseInfo;
  cacheExpirySeconds: number;
  autoUpdateIntervalSeconds: number | null;
  isAdmin: boolean;
};

type SubscriptionYamlInputs = Pick<SubscriptionRow, "encryptedNodes" | "encryptedConfig" | "encryptedSubscriptionInfo">;
type SubscriptionYamlContent = Pick<GeneratedSubscriptionYaml, "yaml" | "subscriptionInfo">;

// Keep the cache private to the isolate. Every request still resolves the current token in the database.
const workerYamlCache = new Map<string, { inputs: SubscriptionYamlInputs; content: SubscriptionYamlContent }>();
const MAX_YAML_CACHE_ENTRIES = 16;
const MAX_YAML_CACHE_ENTRY_LENGTH = 512 * 1024;
const WORKER_ACCESS_WRITE_INTERVAL_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateLocalSubscriptionNodes(value: unknown): ParsedNode[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value) && value.length > MAX_NODES_PER_SUBSCRIPTION) {
    throw new Error(`Node count cannot exceed ${MAX_NODES_PER_SUBSCRIPTION}.`);
  }
  return validateSubscriptionNodeList(value);
}

function buildLocalSubscriptionUrl(token: string): string {
  return `${getAppUrl()}/api/subscriptions/${token}/config.yaml`;
}

function buildLocalSubscriptionConfig(
  body: Record<string, unknown>,
  existingConfig: Record<string, unknown> = {}
): Record<string, unknown> {
  return normalizeSubscriptionConfigForPersistence(
    {
      config: body.config,
      smartNodeMatchingEnabled: body.smartNodeMatchingEnabled,
    },
    {
      existingConfig,
      idFactory: randomUUID,
      splitUrlLines: true,
      mergeExistingConfig: false,
      defaultSmartNodeMatchingEnabled: true,
    }
  );
}

function assertNodeNameFilterKeepsOutput(
  nodes: ParsedNode[],
  config: Record<string, unknown>
): void {
  if (nodes.length === 0) return;
  const options = buildGenerateOptionsFromConfig(config, { nodes });
  const hasProxyProviders = Boolean(
    options.proxyProviders && Object.keys(options.proxyProviders).length > 0
  );
  if (options.nodes.length === 0 && !hasProxyProviders) {
    throw new Error("过滤后没有可用节点");
  }
}

export function generateLocalSubscriptionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function readSubscriptionSecrets(row: SubscriptionRow) {
  return {
    urls: decryptJson<string[]>(row.encryptedUrls, []),
    nodes: decryptJson<ParsedNode[]>(row.encryptedNodes, []),
    config: decryptJsonObject(row.encryptedConfig),
    subscriptionInfo:
      normalizeSubscriptionInfoForPersistence(decryptJson<unknown>(row.encryptedSubscriptionInfo, {})) ?? {},
  };
}

export function formatSubscription(row: SubscriptionRow): SubscriptionSummary {
  const secrets = readSubscriptionSecrets(row);
  const subscriptionUrl = buildLocalSubscriptionUrl(row.token);
  return serializeSubscriptionSummaryData(row, secrets, {
    subscriptionUrl,
    yamlUrl: subscriptionUrl,
    dateMode: "iso",
    includeCounts: true,
    includeFailureSourceState: false,
    includeLastAttemptedAt: true,
  }) as SubscriptionSummary;
}

export function formatSubscriptionDetail(row: SubscriptionRow): SubscriptionDetail {
  const secrets = readSubscriptionSecrets(row);
  const subscriptionUrl = buildLocalSubscriptionUrl(row.token);
  return serializeSubscriptionDetailData(row, secrets, {
    subscriptionUrl,
    yamlUrl: subscriptionUrl,
    dateMode: "iso",
    includeCounts: true,
    includeFailureSourceState: false,
    includeLastAttemptedAt: true,
  }) as SubscriptionDetail;
}

export async function listSubscriptions(ownerId: string): Promise<SubscriptionSummary[]> {
  const rows = await prisma.subscription.findMany({
    where: { ownerId },
    include: { autoUpdateState: true },
    orderBy: { updatedAt: "desc" },
  });
  return rows.map(formatSubscription);
}

export async function createSubscription(ownerId: string, body: unknown): Promise<SubscriptionSummary> {
  if (!isRecord(body)) {
    throw new Error("Invalid request body.");
  }
  const name = normalizeSubscriptionName(body.name);
  if (!name) throw new Error("Subscription name is required.");

  const urls = normalizeSubscriptionUrlList(body.urls);
  const nodes = validateLocalSubscriptionNodes(body.nodes);
  if (urls.length === 0 && nodes.length === 0) throw new Error("At least one URL or node is required.");

  const config = buildLocalSubscriptionConfig(body);
  assertNodeNameFilterKeepsOutput(nodes, config);
  const autoUpdateInterval = normalizeLocalAutoUpdateIntervalSeconds(body.autoUpdateInterval);
  const subscriptionInfo = normalizeSubscriptionInfoForPersistence(body.subscriptionInfo) ?? {};

  const row = await prisma.subscription.create({
    data: {
      ownerId,
      name,
      token: generateLocalSubscriptionToken(),
      encryptedUrls: encryptJson(urls),
      encryptedNodes: encryptJson(nodes),
      encryptedConfig: encryptJson(config),
      encryptedSubscriptionInfo: encryptJson(subscriptionInfo),
      autoUpdateInterval,
    },
    include: { autoUpdateState: true },
  });
  return formatSubscription(row);
}

export async function duplicateSubscription(ownerId: string, id: string): Promise<SubscriptionSummary | null> {
  const source = await prisma.subscription.findFirst({ where: { id, ownerId } });
  return source ? createSubscription(ownerId, buildDuplicateSubscriptionInput(source, readSubscriptionSecrets(source))) : null;
}

export async function updateSubscription(ownerId: string, id: string, body: unknown): Promise<SubscriptionSummary | null> {
  if (!isRecord(body)) throw new Error("Invalid request body.");
  const current = await prisma.subscription.findFirst({ where: { id, ownerId }, include: { autoUpdateState: true } });
  if (!current) return null;

  const currentSecrets = readSubscriptionSecrets(current);
  const name = normalizeSubscriptionName(body.name) || current.name;
  const data: Record<string, unknown> = { name };
  const hasUrls = "urls" in body;
  const hasNodes = "nodes" in body;
  const hasConfig = "config" in body || "smartNodeMatchingEnabled" in body;
  const nextNodes = hasNodes ? validateLocalSubscriptionNodes(body.nodes) : currentSecrets.nodes;
  let nextConfig = currentSecrets.config;

  if (hasUrls) {
    data.encryptedUrls = encryptJson(normalizeSubscriptionUrlList(body.urls));
  }
  if (hasNodes) {
    data.encryptedNodes = encryptJson(nextNodes);
  }
  if (hasConfig) {
    nextConfig = buildLocalSubscriptionConfig(body, currentSecrets.config);
    data.encryptedConfig = encryptJson(nextConfig);
  }
  if ("subscriptionInfo" in body) {
    data.encryptedSubscriptionInfo = encryptJson(normalizeSubscriptionInfoForPersistence(body.subscriptionInfo) ?? {});
  }

  if (hasUrls || hasNodes || hasConfig) {
    const nextUrls = hasUrls ? normalizeSubscriptionUrlList(body.urls) : currentSecrets.urls;
    if (nextUrls.length === 0 && nextNodes.length === 0) {
      throw new Error("At least one URL or node is required.");
    }
    assertNodeNameFilterKeepsOutput(nextNodes, nextConfig);
  }

  let resetAutoUpdateState = false;
  if ("autoUpdateInterval" in body) {
    const nextAutoUpdateInterval = normalizeLocalAutoUpdateIntervalSeconds(body.autoUpdateInterval);
    data.autoUpdateInterval = nextAutoUpdateInterval;
    resetAutoUpdateState = current.autoUpdateInterval === null && nextAutoUpdateInterval !== null;
  }

  if (process.env.SUBBOOST_CLOUDFLARE === "true") {
    const updated = await writeD1Subscription(current.id, current.updatedAt, data,
      resetAutoUpdateState ? createResetSubscriptionAutoUpdateState() : undefined);
    if (!updated) throw new Error("Subscription changed while update was in progress.");
    const row = await prisma.subscription.findUniqueOrThrow({ where: { id: current.id }, include: { autoUpdateState: true } });
    return formatSubscription(row);
  }
  const row = await prisma.$transaction(async (tx) => {
    if (resetAutoUpdateState) {
      await tx.subscriptionAutoUpdateState.upsert({
        where: { subscriptionId: current.id },
        create: { subscriptionId: current.id },
        update: createResetSubscriptionAutoUpdateState(),
      });
    }
    return tx.subscription.update({
      where: { id: current.id },
      data,
      include: { autoUpdateState: true },
    });
  });
  return formatSubscription(row);
}

export async function getSubscription(ownerId: string, id: string): Promise<SubscriptionDetail | null> {
  const row = await prisma.subscription.findFirst({
    where: { id, ownerId },
    include: { autoUpdateState: true },
  });
  return row ? formatSubscriptionDetail(row) : null;
}

export async function deleteSubscription(ownerId: string, id: string): Promise<boolean> {
  const row = await prisma.subscription.findFirst({ where: { id, ownerId }, select: { id: true } });
  if (!row) return false;
  await prisma.subscription.delete({ where: { id: row.id } });
  return true;
}

export async function resetSubscriptionLink(ownerId: string, id: string, expectedToken: string) {
  const token = generateLocalSubscriptionToken();
  const result = await prisma.subscription.updateMany({
    where: { id, ownerId, token: expectedToken },
    data: { token },
  });
  if (result.count !== 1) {
    const exists = await prisma.subscription.findFirst({ where: { id, ownerId }, select: { id: true } });
    return { status: exists ? "stale" as const : "not_found" as const };
  }
  return { status: "updated" as const, subscription: { id, token, subscriptionUrl: buildLocalSubscriptionUrl(token) } };
}

export function buildSubscriptionFetchCallbacks() {
  return {
    fetchUrlNodes: async (source: SavedSource) => {
      const imported = await importSourceUrlDirect({
        url: source.content,
        ...(source.userinfoUrl ? { userinfoUrl: source.userinfoUrl } : {}),
        ...(source.userinfoUserAgent ? { userinfoUserAgent: source.userinfoUserAgent } : {}),
      });
      if (imported.ok) {
        return {
          ok: true,
          nodes: imported.parsedNodes,
          errors: imported.parseErrors,
          headers: imported.headers,
        };
      }
      return {
        ok: false,
        nodes: [],
        responseStatus: imported.responseStatus,
        error: imported.error,
        errorInfo: imported.errorInfo,
        publicReason: imported.publicReason ?? undefined,
      };
    },
    fetchUrlUserInfo: async (source: SavedSource) => {
      return fetchSourceUserInfoHeadersDirect(source);
    },
  };
}

export function buildSubscriptionCacheExpiry(from: Date): Date {
  return new Date(from.getTime() + CACHE_TTL_SECONDS * 1000);
}

async function persistRefreshSuccess(params: {
  subscriptionId: string;
  expectedUpdatedAt: Date;
  snapshot: RefreshNodeSnapshotResult;
  config: Record<string, unknown>;
  cachedAt: Date;
}): Promise<boolean> {
  if (process.env.SUBBOOST_CLOUDFLARE === "true") {
    return writeD1Subscription(params.subscriptionId, params.expectedUpdatedAt, {
      encryptedNodes: encryptJson(params.snapshot.nodes),
      encryptedConfig: encryptJson(params.config),
      encryptedSubscriptionInfo: encryptJson(params.snapshot.subscriptionInfo),
      lastUpdatedAt: params.cachedAt,
      cacheExpiresAt: buildSubscriptionCacheExpiry(params.cachedAt),
    }, createResetSubscriptionAutoUpdateState());
  }
  return prisma.$transaction(async (tx) => {
    const updated = await tx.subscription.updateMany({
      where: { id: params.subscriptionId, updatedAt: params.expectedUpdatedAt },
      data: {
        encryptedNodes: encryptJson(params.snapshot.nodes),
        encryptedConfig: encryptJson(params.config),
        encryptedSubscriptionInfo: encryptJson(params.snapshot.subscriptionInfo),
        lastUpdatedAt: params.cachedAt,
        cacheExpiresAt: buildSubscriptionCacheExpiry(params.cachedAt),
        updatedAt: params.cachedAt,
      },
    });
    if (updated.count !== 1) return false;
    await tx.subscriptionAutoUpdateState.upsert({
      where: { subscriptionId: params.subscriptionId },
      create: { subscriptionId: params.subscriptionId },
      update: createResetSubscriptionAutoUpdateState(),
    });
    return true;
  });
}

export async function refreshSubscription(ownerId: string, id: string) {
  const row = await prisma.subscription.findFirst({ where: { id, ownerId }, include: { autoUpdateState: true } });
  if (!row) return null;

  const secrets = readSubscriptionSecrets(row);
  const snapshot = await refreshNodeSnapshot({
    config: secrets.config,
    urls: secrets.urls,
    storedNodes: secrets.nodes,
    ...buildSubscriptionFetchCallbacks(),
  });
  const refreshResult = prepareRefreshCacheResult({
    config: secrets.config,
    snapshot,
    maxNodesPerSubscription: MAX_NODES_PER_SUBSCRIPTION,
  });

  if (!refreshResult.ok) {
    return {
      ok: false as const,
      response: buildManualRefreshFailureResponse({
        refreshResult,
        maxNodesPerSubscription: MAX_NODES_PER_SUBSCRIPTION,
      }),
    };
  }

  const cachedAt = new Date();
  const persisted = await persistRefreshSuccess({
    subscriptionId: row.id,
    expectedUpdatedAt: row.updatedAt,
    snapshot,
    config: refreshResult.refreshedConfig,
    cachedAt,
  });
  if (!persisted) {
    return {
      ok: false as const,
      response: {
        body: { error: "Subscription changed while refresh was in progress.", code: "SUBSCRIPTION_CHANGED" },
        status: 409,
      },
    };
  }
  return {
    ok: true as const,
    body: buildManualRefreshSuccessResponseBody({
      subscriptionId: row.id,
      refreshResult,
      snapshot,
      cachedAt,
    }),
  };
}

function renderSubscriptionYaml(inputs: SubscriptionYamlInputs): SubscriptionYamlContent | null {
  const nodes = decryptJson<ParsedNode[]>(inputs.encryptedNodes, []);
  const config = decryptJsonObject(inputs.encryptedConfig);
  const { testUrl, testInterval } = getEffectiveTestOptions(config);
  const proxyProviders = buildProxyProvidersFromConfig(config, { testUrl, testInterval });
  if (nodes.length === 0 && !proxyProviders) return null;
  const yaml = generateClashYaml(
    buildGenerateOptionsFromConfig(config, { nodes, proxyProviders })
  );
  const subscriptionInfo =
    normalizeSubscriptionInfoForPersistence(decryptJson<unknown>(inputs.encryptedSubscriptionInfo, {})) ?? {};
  return { yaml, subscriptionInfo };
}

function getWorkerSubscriptionYaml(id: string, inputs: SubscriptionYamlInputs): SubscriptionYamlContent | null {
  const cached = workerYamlCache.get(id);
  workerYamlCache.delete(id);
  if (
    cached?.inputs.encryptedNodes === inputs.encryptedNodes &&
    cached.inputs.encryptedConfig === inputs.encryptedConfig &&
    cached.inputs.encryptedSubscriptionInfo === inputs.encryptedSubscriptionInfo
  ) {
    workerYamlCache.set(id, cached);
    return cached.content;
  }

  const content = renderSubscriptionYaml(inputs);
  if (content && inputs.encryptedNodes.length + inputs.encryptedConfig.length +
      (inputs.encryptedSubscriptionInfo?.length ?? 0) + content.yaml.length <= MAX_YAML_CACHE_ENTRY_LENGTH) {
    if (workerYamlCache.size >= MAX_YAML_CACHE_ENTRIES) {
      const oldest = workerYamlCache.keys().next();
      if (!oldest.done) workerYamlCache.delete(oldest.value);
    }
    workerYamlCache.set(id, { inputs, content });
  }
  return content;
}

export async function generateSubscriptionYaml(token: string): Promise<GeneratedSubscriptionYaml | null> {
  const row = await prisma.subscription.findUnique({
    where: { token },
    select: {
      id: true,
      name: true,
      autoUpdateInterval: true,
      lastAccessedAt: true,
      encryptedNodes: true,
      encryptedConfig: true,
      encryptedSubscriptionInfo: true,
    },
  });
  if (!row) return null;
  const { id, name, autoUpdateInterval, lastAccessedAt, ...inputs } = row;
  const inWorker = process.env.SUBBOOST_CLOUDFLARE === "true";
  const content = inWorker
    ? getWorkerSubscriptionYaml(id, inputs)
    : renderSubscriptionYaml(inputs);
  if (!content) return null;
  const now = new Date();
  if (inWorker) {
    const cutoff = new Date(now.getTime() - WORKER_ACCESS_WRITE_INTERVAL_MS);
    if (!lastAccessedAt || lastAccessedAt <= cutoff) {
      // Recheck at write time so concurrent downloads and token rotation cannot record a stale access.
      await getD1Database().prepare(`UPDATE "Subscription" SET "lastAccessedAt" = ?
        WHERE "id" = ? AND "token" = ?
          AND ("lastAccessedAt" IS NULL OR julianday("lastAccessedAt") <= julianday(?))`)
        .bind(d1Value(now), id, token, d1Value(cutoff)).run();
    }
  } else {
    await prisma.subscription.update({ where: { id }, data: { lastAccessedAt: now } });
  }
  return {
    ...content,
    name,
    cacheExpirySeconds: CACHE_TTL_SECONDS,
    autoUpdateIntervalSeconds: autoUpdateInterval,
    isAdmin: true,
  };
}
