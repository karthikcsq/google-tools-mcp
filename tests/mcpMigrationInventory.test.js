import { expect, it } from '@jest/globals';
import { collectMigrationInventory } from '../scripts/inventory-mcp-migration.mjs';

it('keeps the removed MCP runtime and session APIs out of the source tree', async () => {
    const { findings } = await collectMigrationInventory();
    expect(findings).toMatchObject({
        fastMcpImports: [],
        rawMcpSdkImports: [],
        userErrorImports: [],
        contextLogCallSites: [],
    });
}, 120_000);
