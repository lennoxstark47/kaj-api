import { writeFile } from 'node:fs/promises';
import { openApiDocument } from '../src/http/openapi.js';
import { routes } from '../src/http/routes.js';

await writeFile('openapi.json', `${JSON.stringify(openApiDocument(routes), null, 2)}\n`);
console.log(`Wrote openapi.json with ${routes.length} routes.`);
