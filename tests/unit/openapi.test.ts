import { describe, expect, it } from 'vitest';
import { validate } from '@scalar/openapi-parser';

import { buildOpenApiDocument } from '../../src/lib/contract/openapi.ts';

describe('OpenAPI service contract', () => {
  it('is a valid OpenAPI 3.1 document for pontmore/escrow-http@1', async () => {
    const document = buildOpenApiDocument('https://escrow.example.com');
    const result = await validate(JSON.stringify(document));

    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(document['x-pontmore-contract']).toBe('pontmore/escrow-http@1');
    expect(Object.keys(document.paths as object).sort()).toEqual(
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
    expect((document.servers as { url: string }[])[0]?.url).toBe(
      'https://escrow.example.com'
    );
  });
});
