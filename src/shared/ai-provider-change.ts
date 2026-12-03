import { z } from "zod";
export const providerCreateSchema = z
  .object({
    provider: z.enum(["OPENAI_COMPAT", "OLLAMA"]),
    baseUrl: z.string().url().max(2000),
    model: z.string().min(1).max(120),
    embeddingModel: z.string().min(1).max(120),
    apiKey: z.string().max(400).nullable().optional(),
    purpose: z.enum(["BOTH", "LLM", "EMBEDDING"]).optional(),
    note: z.string().max(200).nullable().optional(),
  })
  .strict();
export const providerPatchSchema = providerCreateSchema
  .omit({ provider: true })
  .partial()
  .extend({ isActive: z.boolean().optional() })
  .strict();
export const providerMutationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), input: providerCreateSchema }),
  z.object({
    action: z.literal("update"),
    id: z.string().uuid(),
    patch: providerPatchSchema,
  }),
  z.object({ action: z.literal("default"), id: z.string().uuid() }),
  z.object({ action: z.literal("delete"), id: z.string().uuid() }),
  z.object({ action: z.literal("rebuild"), id: z.string().uuid() }),
]);
export type ProviderMutation = z.infer<typeof providerMutationSchema>;

export interface EmbeddingChangeView {
  id: string;
  status: string;
  sourceModel: string | null;
  targetModel: string;
  sourceRevision: string | null;
  targetRevision: string;
  total: number;
  processed: number;
  jobId: string | null;
  errorCode: string | null;
  createdAt: string;
  expiresAt: string;
}
export interface EmbeddingChangePreview extends EmbeddingChangeView {
  token: string;
  documents: number;
  chunks: number;
  dimensions: number | null;
  targetHost: string | null;
  rebuildRequired: boolean;
}
