import { describe, expect, it } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';

describe('plain log labels', () => {
    it('keeps interpolation and concatenation out of the persisted argument', () => {
        const violations = [];
        for (const file of readdirSync('dist', { recursive: true }).filter(name => name.endsWith('.js'))) {
            const source = readFileSync(join('dist', file), 'utf8');
            function inspect(node) {
                if (!node || typeof node !== 'object') return;
                const call = node.callee;
                if (call && !['p', 'ui'].includes(call.object?.object?.name) && ['debug', 'info', 'warn', 'error'].includes(call.property?.name)
                    && ['log', 'logger', 'defaultLogger'].includes(call.object?.name ?? call.object?.property?.name)) {
                    const arg = node.arguments[0];
                    if (arg?.type === 'TemplateLiteral' && arg.expressions.length || arg?.type === 'BinaryExpression' && arg.operator === '+') {
                        violations.push(`${file}:${node.loc.start.line}`);
                    }
                }
                for (const child of Object.values(node)) {
                    if (Array.isArray(child)) child.forEach(inspect);
                    else if (child?.type) inspect(child);
                }
            }
            inspect(parse(source, { sourceType: 'module' }).program);
        }
        expect(violations).toEqual([]);
    });
});
