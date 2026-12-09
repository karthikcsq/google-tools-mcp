// Gmail Label tools — consolidated dispatch tool (issue #31/#32/#33).
// manageLabel replaces create/patch/delete/get/list_label(s).
import { z } from 'zod';
import { UserError } from '../../errors.js';
import { getGmailClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'manageLabel',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Manage Gmail labels: create (name), patch/delete/get (id), list.',
        parameters: z.object({
            action: z.enum(['create', 'patch', 'delete', 'get', 'list']),
            id: z.string().optional(),
            name: z.string().optional(),
            messageListVisibility: z.enum(['show', 'hide']).optional(),
            labelListVisibility: z.enum(['labelShow', 'labelShowIfUnread', 'labelHide']).optional(),
            color: z.object({
                textColor: z.string(),
                backgroundColor: z.string(),
            }).optional(),
        }),
        execute: async (params) => {
            if (params.action === 'create' && !params.name) {
                throw new UserError('manageLabel action="create" requires name.');
            }
            if (['patch', 'delete', 'get'].includes(params.action) && !params.id) {
                throw new UserError(`manageLabel action="${params.action}" requires id.`);
            }
            const gmail = await getGmailClient();
            const { action, id, ...labelData } = params;
            let data;
            switch (action) {
                case 'create':
                    ({ data } = await gmail.users.labels.create({ userId: 'me', requestBody: labelData }));
                    break;
                case 'patch':
                    ({ data } = await gmail.users.labels.patch({ userId: 'me', id, requestBody: labelData }));
                    break;
                case 'delete':
                    ({ data } = await gmail.users.labels.delete({ userId: 'me', id }));
                    break;
                case 'get':
                    ({ data } = await gmail.users.labels.get({ userId: 'me', id }));
                    break;
                case 'list':
                    ({ data } = await gmail.users.labels.list({ userId: 'me' }));
                    break;
            }
            return JSON.stringify(data || { success: true });
        },
    });
}
