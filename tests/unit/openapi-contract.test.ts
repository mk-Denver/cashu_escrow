import { validate } from '@scalar/openapi-parser';
import { describe, expect, it } from 'vitest';

import { buildOpenApiDocument } from '../../src/lib/contract/openapi.ts';

describe('contract OpenAPI', () => {
  it('is a valid OpenAPI 3.1 document whose server is the operation prefix', async () => {
    const document = buildOpenApiDocument('http://127.0.0.1:3000');
    const result = await validate(JSON.stringify(document));

    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(document.servers).toEqual([
      {
        url: 'http://127.0.0.1:3000',
        description:
          'Operation prefix from SERVICE_BASE_URL. Clients MUST call this prefix.',
      },
    ]);
    expect(
      Object.keys(document.paths as Record<string, unknown>).sort()
    ).toEqual(
      [
        '/coordinations',
        '/coordinations/{coordination_id}',
        '/coordinations/{coordination_id}/actions',
        '/coordinations/{coordination_id}/funding',
        '/coordinations/{coordination_id}/funding-instructions',
        '/coordinations/{coordination_id}/payout',
        '/coordinations/{coordination_id}/recovery',
        '/coordinations/{coordination_id}/refund-target',
        '/interface',
        '/openapi.json',
        '/quotes',
        '/quotes/{digest}',
      ].sort()
    );
  });
});
