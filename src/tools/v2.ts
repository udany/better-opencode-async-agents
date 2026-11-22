import { z } from "zod";

export interface V2ToolContext {
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
  signal: AbortSignal;
  progress: (update: Record<string, unknown>) => Promise<void>;
}

type MetadataUpdate = {
  title?: string;
  metadata?: Record<string, unknown>;
};

type Execute = (
  args: never,
  context: V2ToolContext & { metadata: (update: MetadataUpdate) => void }
) => Promise<string>;

export interface V2ToolDefinition {
  name: string;
  description: string;
  input: Record<string, unknown>;
  execute: (
    input: unknown,
    context: V2ToolContext
  ) => Promise<{ content: string; metadata?: Record<string, unknown> }>;
}

/**
 * Adapts a V1-style tool body to the V2 tool shape.
 *
 * V1 tools declared zod `args`, returned a plain string, and pushed call
 * metadata through `context.metadata(...)`. V2 takes JSON Schema as `input`,
 * returns `{ content, metadata }`, and has no context metadata method.
 */
export function defineTool(def: {
  name: string;
  description: string;
  args: z.ZodRawShape;
  execute: Execute;
}): V2ToolDefinition {
  return {
    name: def.name,
    description: def.description,
    input: z.toJSONSchema(z.object(def.args)) as Record<string, unknown>,
    async execute(input, context) {
      const collected: Record<string, unknown> = {};
      const toolContext = {
        ...context,
        metadata: (update: MetadataUpdate) => {
          if (update.title) collected.title = update.title;
          if (update.metadata) Object.assign(collected, update.metadata);
        },
      };

      const content = await def.execute(input as never, toolContext);
      return {
        content,
        metadata: Object.keys(collected).length > 0 ? collected : undefined,
      };
    },
  };
}
