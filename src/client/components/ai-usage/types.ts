import type { AiCallView } from "../../../shared/ai-usage.ts";
type Summary = Record<string, number | null>;
export type AiUsageResult = {
  from?: string;
  to?: string;
  granularity?: "hour" | "day";
  trend?: ({ at: string } & Record<string, string | number | null>)[];
  distributions?: Record<
    string,
    {
      label: string | null;
      modelCalls: number;
      totalTokens: number | null;
      unknownTotalAttempts: number;
    }[]
  >;
  modelsTruncated?: boolean;
  total: number;
  page: number;
  pageSize: number;
  summary: Summary;
  models: {
    model: string | null;
    revision: string | null;
    provider: string | null;
    endpointHost?: string | null;
    dimensions?: number | null;
    modelCalls: number;
    totalTokens: number | null;
    unknownTotalAttempts: number;
  }[];
  rows: AiCallView[];
  legacy: {
    periodStart: string;
    tokens: number;
    calls: number;
    queries: number;
  }[];
  legacySummary?: {
    from: string;
    to: string;
    tokens: number;
    calls: number;
    queries: number;
    days: number;
  } | null;
};
