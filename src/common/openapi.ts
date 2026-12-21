import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

export function loadOpenApiSpec(
  specPath: string = path.resolve(process.cwd(), 'docs/openapi.yaml'),
): Record<string, unknown> {
  const raw = readFileSync(specPath, 'utf8');
  const parsed: unknown = parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid OpenAPI spec at ${specPath}`);
  }
  return parsed as Record<string, unknown>;
}
