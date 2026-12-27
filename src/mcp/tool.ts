import type {
  CallToolResult,
  StandardSchemaWithJSON,
  ToolAnnotations,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Ctx } from '../services/context.js';
import { AppError } from '../services/errors.js';
import { fieldNames, listOf, type Field } from '../services/workflow.js';
import { whoMay, type Permission } from '../services/permissions.js';

/** What a tool does to Kaj's data. It decides the hints, the scope it needs and the rate limit. */
type Kind = 'read' | 'add' | 'overwrite' | 'advance';

export type Tool = {
  name: string;
  title: string;
  description: string;
  kind: Kind;
  /** What the person needs. The service enforces it; naming it here lets the tests check it. */
  permission: Permission;
  input: z.ZodType;
  output: z.ZodType;
  run: (ctx: Ctx, input: never) => Promise<object>;
};

export const tool = <I extends z.ZodObject, O extends z.ZodObject>(
  definition: Omit<Tool, 'input' | 'output' | 'run'> & {
    input: I;
    output: O;
    run: (ctx: Ctx, input: z.output<I>) => Promise<z.input<O>>;
  },
): Tool => definition;

/**
 * A tool's output schema as clients see it, open to fields it doesn't name. Claude keeps the list of
 * tools and checks every answer against it, also after an update of Kaj. Zod publishes objects as
 * closed, and then a field that the update added makes a good answer look like a mistake. What Kaj
 * sends stays strict: runTool drops whatever the tool doesn't declare.
 */
export const published = (output: z.ZodType): StandardSchemaWithJSON => {
  const standard = output['~standard'];
  return {
    '~standard': {
      ...standard,
      jsonSchema: {
        ...standard.jsonSchema,
        output: ({ target }) =>
          z.toJSONSchema(output, {
            target,
            io: 'output',
            override: ({ jsonSchema }) => {
              if (jsonSchema.additionalProperties === false) delete jsonSchema.additionalProperties;
            },
          }),
      },
    },
  };
};

export const hints: Record<Kind, ToolAnnotations> = {
  read: { readOnlyHint: true, openWorldHint: false },
  add: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  overwrite: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  /** A step that can't be taken back, or repeated. */
  advance: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
};

const refusal = (message: string): CallToolResult => ({
  content: [{ type: 'text', text: message }],
  isError: true,
});

/**
 * Runs a tool. Mistakes come back as a message Claude can act on. Anything unexpected is reported
 * to onUnexpected and never shown, because database errors carry the values that were sent.
 */
export async function runTool(
  { run, output }: Tool,
  ctx: Ctx,
  input: unknown,
  onUnexpected: (error: unknown) => void,
): Promise<CallToolResult> {
  try {
    const result = output.parse(await run(ctx, input as never)) as Record<string, unknown>;
    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: result,
    };
  } catch (error) {
    if (!(error instanceof AppError)) {
      onUnexpected(error);
      return refusal(
        'Something went wrong in Kaj, and nothing was changed. Try again in a moment.',
      );
    }
    const { permission } = error.details;
    if (error.code === 'forbidden' && typeof permission === 'string') {
      return refusal(
        `${error.message} It needs the role of ${whoMay(permission)}. Someone with that role can do it, or change your role in Kaj.`,
      );
    }
    // A field the workflow wants is the person's to decide, never Claude's to guess.
    if (error.code === 'move_not_ready') {
      const missing = (error.details.missing ?? []) as Field[];
      if (missing.length === 0) return refusal(error.message);
      const words = listOf(missing.map((field) => fieldNames[field]));
      const them = missing.length === 1 ? 'it' : 'them';
      return refusal(
        `${error.message}\nAsk the person for ${words}. Don't choose ${them} yourself.`,
      );
    }
    return refusal(error.message);
  }
}
