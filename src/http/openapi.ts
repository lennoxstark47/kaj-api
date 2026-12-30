import { z } from 'zod';
import { apiError } from '../contract/index.js';
import type { Route } from './route.js';

const json = (schema: z.ZodType, io: 'input' | 'output') => {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: 'any' });
  return { content: { 'application/json': { schema: rest } } };
};

/** A file as it is, for routes with "upload". */
const bytes = {
  content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
};
const fileName = {
  name: 'x-kaj-file-name',
  in: 'header',
  required: true,
  description: 'The name of the file, as encodeURIComponent writes it',
  schema: { type: 'string' },
};

type ObjectSchema = { properties?: Record<string, unknown>; required?: string[] };

/** Describes the API from the same schemas that check it. The web app's types come from this. */
export function openApiDocument(routes: Route[]) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    const path = route.path.replace(/:(\w+)/g, '{$1}');
    const inPath = [...route.path.matchAll(/:(\w+)/g)].map((match) => ({
      name: match[1],
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));
    const query = route.query
      ? (z.toJSONSchema(route.query, { io: 'input' }) as ObjectSchema)
      : undefined;
    const inQuery = Object.entries(query?.properties ?? {}).map(([name, schema]) => ({
      name,
      in: 'query',
      required: query?.required?.includes(name) ?? false,
      schema,
    }));
    (paths[path] ??= {})[route.method] = {
      summary: route.summary,
      'x-access': route.access,
      parameters: [
        ...inPath,
        ...inQuery,
        ...(route.upload === null || route.part ? [] : [fileName]),
      ],
      ...(route.upload !== null
        ? { requestBody: { required: true, ...bytes } }
        : route.body
          ? { requestBody: { required: true, ...json(route.body, 'input') } }
          : {}),
      responses: {
        [route.status]: {
          description: 'Success',
          ...(route.file ? { content: { 'text/csv': { schema: { type: 'string' } } } } : {}),
          ...(route.attachment ? bytes : {}),
          ...(route.download
            ? { content: { 'application/zip': { schema: { type: 'string', format: 'binary' } } } }
            : {}),
          ...(route.response ? json(route.response, 'output') : {}),
        },
        default: { description: 'Error', ...json(apiError, 'output') },
      },
    };
  }
  return { openapi: '3.1.0', info: { title: 'Kaj API', version: '1' }, paths };
}
