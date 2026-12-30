import type { z } from 'zod';
import type { Permission } from '../services/permissions.js';
import type { Download } from '../services/project-moves/export.js';
import type { ReadableFile } from '../services/files/attachments.js';
import type { Ctx, Session } from '../services/context.js';

export type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Who may call a route. The services enforce it; declaring it here lets the tests check it. */
export type Access =
  | { kind: 'public'; reason: string }
  | { kind: 'session' }
  | { kind: 'workspace'; permission: Permission };

type Schema = z.ZodType | undefined;
type Output<S extends Schema> = S extends z.ZodType ? z.output<S> : undefined;

type Shape<P extends Schema, Q extends Schema, B extends Schema, R extends Schema> = {
  summary: string;
  params?: P;
  query?: Q;
  body?: B;
  /** Leave out for 204. Anything the schema doesn't name is removed from the answer. */
  response?: R;
  status?: number;
  /** Answers with a CSV file to save, instead of JSON. */
  file?: true;
  /** Takes a file as it is, of this many bytes at most, with its name in the header x-kaj-file-name. */
  upload?: number;
  /** With upload: one part of a file, whose name is known already. */
  part?: true;
  /** Answers with a file that someone attached, which can be of any kind. */
  attachment?: true;
  /** Answers with a ZIP file to save, sent as it is made. */
  download?: true;
};
/** What a route with "file" answers. */
export type File = { name: string; text: string };

export type Call<P extends Schema, Q extends Schema, B extends Schema> = {
  params: Output<P>;
  query: Output<Q>;
  body: Output<B>;
  /** Network address, for rate limits. */
  address: string;
  requestId: string;
  cookie: { token: string | undefined; set: (token: string) => void; clear: () => void };
};

type Answer<R extends Schema> = Promise<
  R extends z.ZodType ? z.input<R> : void | File | ReadableFile | Download
>;

export type Route = {
  method: Method;
  /** The full path, in Express form. */
  path: string;
  access: Access;
  summary: string;
  params: Schema;
  query: Schema;
  body: Schema;
  response: Schema;
  status: number;
  file: boolean;
  upload: number | null;
  part: boolean;
  attachment: boolean;
  download: boolean;
  handler: (
    call: Call<z.ZodType, z.ZodType, z.ZodType>,
    who: { session: Session | null; ctx: Ctx | null },
  ) => Promise<unknown>;
};

function build(
  method: Method,
  path: string,
  access: Access,
  shape: Shape<Schema, Schema, Schema, Schema>,
  handler: unknown,
): Route {
  return {
    method,
    path,
    access,
    summary: shape.summary,
    params: shape.params,
    query: shape.query,
    body: shape.body,
    response: shape.response,
    status:
      shape.status ??
      (shape.response || shape.file || shape.attachment || shape.download ? 200 : 204),
    file: shape.file ?? false,
    upload: shape.upload ?? null,
    part: shape.part ?? false,
    attachment: shape.attachment ?? false,
    download: shape.download ?? false,
    handler: handler as Route['handler'],
  };
}

/** Open to anyone. Say why. */
export const publicRoute = <
  P extends Schema = undefined,
  Q extends Schema = undefined,
  B extends Schema = undefined,
  R extends Schema = undefined,
>(
  method: Method,
  path: string,
  reason: string,
  shape: Shape<P, Q, B, R>,
  handler: (call: Call<P, Q, B>) => Answer<R>,
) => build(method, `/api/v1${path}`, { kind: 'public', reason }, shape, handler);

/** For any signed-in person, about themselves. */
export const sessionRoute = <
  P extends Schema = undefined,
  Q extends Schema = undefined,
  B extends Schema = undefined,
  R extends Schema = undefined,
>(
  method: Method,
  path: string,
  shape: Shape<P, Q, B, R>,
  handler: (call: Call<P, Q, B>, session: Session) => Answer<R>,
) =>
  build(
    method,
    `/api/v1${path}`,
    { kind: 'session' },
    shape,
    (call: Call<P, Q, B>, who: { session: Session }) => handler(call, who.session),
  );

/** Inside one workspace, naming the permission it needs. */
export const workspaceRoute = <
  P extends Schema = undefined,
  Q extends Schema = undefined,
  B extends Schema = undefined,
  R extends Schema = undefined,
>(
  method: Method,
  path: string,
  permission: Permission,
  shape: Shape<P, Q, B, R>,
  handler: (call: Call<P, Q, B>, ctx: Ctx) => Answer<R>,
) =>
  build(
    method,
    `/api/v1/w/:workspace${path}`,
    { kind: 'workspace', permission },
    shape,
    (call: Call<P, Q, B>, who: { ctx: Ctx }) => handler(call, who.ctx),
  );
