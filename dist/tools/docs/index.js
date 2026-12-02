// Core read/write
import { register as readGoogleDoc } from './readGoogleDoc.js';
import { register as listDocumentTabs } from './listDocumentTabs.js';
import { register as renameTab } from './renameTab.js';
import { register as addTab } from './addTab.js';
import { register as appendToGoogleDoc } from './appendToGoogleDoc.js';
import { register as deleteRange } from './deleteRange.js';
import { register as modifyText } from './modifyText.js';
import { register as batchModifyText } from './batchModifyText.js';
import { register as findAndReplace } from './findAndReplace.js';
import { register as replaceRangeWithMarkdown } from './replaceRangeWithMarkdown.js';
import { register as listHeadings } from './listHeadings.js';
import { register as findText } from './findText.js';
// Structure
import { register as insertTable } from './insertTable.js';
import { register as insertTableWithData } from './insertTableWithData.js';
import { register as insertPageBreak } from './insertPageBreak.js';
import { register as insertImage } from './insertImage.js';
// Sub-domains
import { registerCommentTools } from './comments/index.js';
import { registerFormattingTools } from './formatting/index.js';
export function registerDocsTools(server) {
    // Core read/write
    readGoogleDoc(server);
    listDocumentTabs(server);
    renameTab(server);
    addTab(server);
    appendToGoogleDoc(server);
    deleteRange(server);
    modifyText(server);
    batchModifyText(server);
    findAndReplace(server);
    replaceRangeWithMarkdown(server);
    listHeadings(server);
    findText(server);
    // Structure
    insertTable(server);
    insertTableWithData(server);
    insertPageBreak(server);
    insertImage(server);
    // Sub-domains
    registerFormattingTools(server);
    registerCommentTools(server);
}
