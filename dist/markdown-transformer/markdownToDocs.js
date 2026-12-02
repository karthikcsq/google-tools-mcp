import MarkdownIt from 'markdown-it';
import { buildDefaultForegroundColorStyle, buildUpdateTextStyleRequest, buildUpdateParagraphStyleRequest, } from '../googleDocsApiHelpers.js';
import { MarkdownConversionError } from '../types.js';
// --- Markdown-it Setup ---
function createParser() {
    return new MarkdownIt({
        html: true,
        linkify: true,
        typographer: false,
        breaks: false,
        xhtmlOut: false,
    });
}
function getLinkHref(token) {
    if (token.type !== 'link_open')
        return null;
    const hrefAttr = token.attrs?.find((attr) => attr[0] === 'href');
    return hrefAttr ? hrefAttr[1] : null;
}

// Validate the decoded form as well as the literal Markdown destination so an
// encoded unresolved placeholder cannot become a live link by accident.
function validateLinkDestination(value) {
    let decoded = value;
    try { decoded = decodeURIComponent(value); } catch { /* Inspect literal tokens instead. */ }
    if (/%%[^%]+%%|\{\{[^}]+\}\}|<%=?[^%]*%>|\$\{[^}]+\}/.test(decoded)) {
        return { valid: false, reason: 'it contains an unresolved placeholder' };
    }
    try {
        const { protocol } = new URL(value);
        if (['http:', 'https:', 'mailto:', 'tel:'].includes(protocol)) return { valid: true };
    } catch { /* Relative and invalid destinations remain plain text. */ }
    return { valid: false, reason: 'it is not a supported absolute URL' };
}
function sanitizeInsertText(text, context) {
    const raw = String(text);
    const sanitized = raw.replace(/[\u0000-\u0008\u000C-\u001F]/g, '');
    if (sanitized.length !== raw.length) {
        addWarning(context, 'Removed disallowed control characters from markdown text before sending an InsertText request. Tabs, newlines, and U+000B soft returns are preserved.');
    }
    return sanitized;
}
function getHeadingLevel(token) {
    if (!token.type.startsWith('heading_'))
        return null;
    const match = token.tag.match(/h(\d)/);
    return match ? parseInt(match[1], 10) : null;
}
function getAttr(token, name) {
    return token.attrs?.find((attr) => attr[0].toLowerCase() === name.toLowerCase())?.[1] ?? null;
}
function parseAlignmentFromStyle(style) {
    const match = style?.match(/(?:^|;)\s*text-align\s*:\s*(left|center|right|justify)\s*(?:;|$)/i);
    if (!match)
        return null;
    return alignmentToDocs(match[1]);
}
function alignmentToDocs(value) {
    switch (value.toLowerCase()) {
        case 'center':
            return 'CENTER';
        case 'right':
            return 'END';
        case 'justify':
        case 'justified':
            return 'JUSTIFIED';
        case 'left':
            return 'START';
        default:
            return null;
    }
}
// Human-readable hints for recognized CSS properties, used when a declaration
// is dropped so the warning tells the author what format IS supported.
const STYLE_PROPERTY_HINTS = {
    'color': 'a 6-digit hex value like #ff0000',
    'foreground-color': 'a 6-digit hex value like #ff0000',
    'background-color': 'a 6-digit hex value like #ff0000',
    'background': 'a 6-digit hex value like #ff0000',
    'font-size': 'a point value like 12pt',
    'font-family': 'a plain font name (letters, digits, spaces, hyphens, periods only)',
    'text-align': 'left, center, right, or justify',
};
/**
 * Parses an inline `style="..."` attribute into the subset of formatting this
 * converter understands, AND reports every declaration that could not be
 * applied. This is deny-by-default: nothing is silently dropped without a
 * matching entry in `unhandled` (issue #34 follow-up: recognized tags like
 * <span> were losing unrecognized CSS properties/values with no warning).
 *
 * @param options.allowAlignment - Pass true when the caller separately applies
 *   `text-align` at the paragraph level (e.g. <p>/<div>/table cells) so a
 *   valid `text-align` isn't double-reported as unhandled here.
 * @param options.allowRunFormatting - Whether color/background-color/font-size/
 *   font-family can actually be applied in this context. Only <span> (and other
 *   run-level formatting) pushes these onto the character formatting stack; a
 *   wrapping <p>/<div>/table cell never applies them to its contained text, so
 *   for those callers this must be false -- otherwise a *validly formatted*
 *   declaration (e.g. `color:#ff0000` on a <p>) would be marked "handled" even
 *   though nothing ever consumes it, recreating the exact silent-drop bug this
 *   function exists to prevent. Defaults to true (the <span> case).
 */
function parseStyleDeclarations(style, options = {}) {
    const allowAlignment = options.allowAlignment === true;
    const allowRunFormatting = options.allowRunFormatting !== false;
    const formatting = {};
    const unhandled = [];
    if (!style)
        return { formatting, unhandled };
    for (const declaration of style.split(';')) {
        const [rawName, ...rawValueParts] = declaration.split(':');
        if (!rawName || rawValueParts.length === 0)
            continue;
        const name = rawName.trim().toLowerCase();
        const value = rawValueParts.join(':').trim();
        if (!value)
            continue;
        const isColor = name === 'color' || name === 'foreground-color';
        const isBackground = name === 'background-color' || name === 'background';
        const isFontSize = name === 'font-size';
        const isFontFamily = name === 'font-family';
        if (isColor || isBackground || isFontSize || isFontFamily) {
            if (!allowRunFormatting) {
                unhandled.push({ property: name, value, reason: 'not-applicable-here' });
                continue;
            }
            if (isColor && /^#[0-9a-f]{6}$/i.test(value)) {
                formatting.foregroundColor = value;
                continue;
            }
            if (isBackground && /^#[0-9a-f]{6}$/i.test(value)) {
                formatting.backgroundColor = value;
                continue;
            }
            if (isFontSize) {
                const match = value.match(/^(\d+(?:\.\d+)?)pt$/i);
                if (match) {
                    formatting.fontSize = Number(match[1]);
                    continue;
                }
            }
            if (isFontFamily) {
                const family = value.split(',')[0]?.trim().replace(/^['"]|['"]$/g, '');
                if (family && /^[\w .-]+$/.test(family)) {
                    formatting.fontFamily = family;
                    continue;
                }
            }
            unhandled.push({ property: name, value, reason: 'unsupported-value' });
            continue;
        }
        if (name === 'text-align') {
            const alignment = alignmentToDocs(value);
            if (!alignment) {
                unhandled.push({ property: name, value, reason: 'unsupported-value' });
                continue;
            }
            if (!allowAlignment) {
                unhandled.push({ property: name, value, reason: 'not-applicable-here' });
            }
            continue;
        }
        unhandled.push({ property: name, value, reason: 'unsupported-property' });
    }
    return { formatting, unhandled };
}
/**
 * Emits one warning per style declaration that `parseStyleDeclarations`
 * could not apply, so recognized tags never discard formatting silently.
 */
function addUnhandledStyleWarnings(context, tag, unhandled) {
    for (const { property, value, reason } of unhandled) {
        let detail;
        if (reason === 'not-applicable-here') {
            detail = property === 'text-align'
                ? `text-align is only applied on block-level elements like <p> or <div>, not <${tag}>`
                : `${property} is only applied on inline elements like <span>, not on the <${tag}> wrapper itself`;
        }
        else {
            detail = STYLE_PROPERTY_HINTS[property]
                ? `expected ${STYLE_PROPERTY_HINTS[property]}`
                : 'this CSS property is not supported';
        }
        addWarning(context, `Dropped unsupported style declaration "${property}: ${value}" on <${tag}> (${detail}); the formatting was not applied.`);
    }
}
function parseRichHtmlTag(rawHtml) {
    const trimmed = rawHtml.trim();
    const match = trimmed.match(/^<\/?\s*([a-z0-9]+)([^>]*)\/?>$/i);
    if (!match)
        return null;
    const tag = match[1].toLowerCase();
    const attrs = match[2] ?? '';
    const closing = /^<\s*\//.test(trimmed);
    const selfClosing = /\/\s*>$/.test(trimmed);
    return { tag, attrs, closing, selfClosing };
}
function parseAttrs(rawAttrs) {
    const attrs = {};
    const attrRegex = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
    let match;
    while ((match = attrRegex.exec(rawAttrs)) !== null) {
        attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
    }
    return attrs;
}
const CODE_FONT_FAMILY = 'Roboto Mono';
const CODE_TEXT_HEX = '#188038';
const CODE_BACKGROUND_HEX = '#F1F3F4';
// --- Code Block (table-based) Constants ---
// Google Docs "Code Block" building block is a styled 1x1 table.
// These constants define the visual style for programmatically created code blocks.
const CODE_BLOCK_BG_RGB = { red: 0.937, green: 0.945, blue: 0.953 }; // #EFF1F3
const CODE_BLOCK_BORDER_RGB = { red: 0.855, green: 0.863, blue: 0.878 }; // #DADCE0
// Google's native horizontal-rule color, #878787 (rgb 135/255) — measured by
// rasterizing a PDF export of a doc containing a native (Insert > Horizontal
// line) rule. See the horizontal rule styling comment below for context.
const HR_BORDER_RGB = { red: 0.5294117647, green: 0.5294117647, blue: 0.5294117647 }; // #878787
// IMPORTANT: The Google Docs API always inserts a newline character ("\n") BEFORE
// the table when processing an insertTable request. So calling insertTable at index T
// produces the following document structure:
//
//   T       → paragraph break ("\n") — auto-inserted by the API
//   T + 1   → table.startIndex       (the actual table element)
//   T + 2   → tableRow.startIndex
//   T + 3   → tableCell.startIndex
//   T + 4   → paragraph.startIndex   ← cell content (text insertion point)
//   T + 6   → table.endIndex
//
// Therefore:
//   CELL_CONTENT_OFFSET = 4  (from insertTable target T to cell content at T+4)
//   EMPTY_1x1_TABLE_SIZE = 6 (total positions: 1 newline + 5 table structure)
//   Actual table start for updateTableCellStyle = T + 1 (NOT T)
//
// Verified empirically via documents.get on a real document with a 1x1 table.
const CELL_CONTENT_OFFSET = 4;
const EMPTY_1x1_TABLE_SIZE = 6;
// --- Main Conversion Function ---
/**
 * Converts a markdown string to an array of Google Docs API batch update requests.
 *
 * This is an internal function -- callers should use `insertMarkdown()` from
 * the barrel export instead.
 *
 * @param markdown - The markdown content to convert
 * @param startIndex - The document index where content should be inserted (1-based)
 * @param tabId - Optional tab ID for multi-tab documents
 * @param options - Optional conversion options (e.g. firstHeadingAsTitle)
 * @returns `{ requests, warnings }` — Google Docs API requests (insertions
 *   first, then formatting) and human-readable warnings for any markdown
 *   constructs that were silently dropped during conversion.
 */
export function convertMarkdownToRequests(markdown, startIndex = 1, tabId, options) {
    if (!markdown || markdown.trim().length === 0) {
        return { requests: [], warnings: [] };
    }
    const parser = createParser();
    const tokens = parser.parse(markdown, {});
    const context = {
        startIndex,
        currentIndex: startIndex,
        insertRequests: [],
        formatRequests: [],
        textRanges: [],
        formattingStack: [],
        listStack: [],
        paragraphRanges: [],
        normalParagraphRanges: [],
        listSpacingRanges: [],
        pendingListItems: [],
        openListItemStack: [],
        hrRanges: [],
        codeBlockRanges: [],
        tableState: undefined,
        inTableCell: false,
        paragraphFormattingStack: [],
        htmlParagraphPushStack: [],
        htmlSpanPushStack: [],
        warningCounts: new Map(),
        tabId,
        titleConsumed: false,
        firstHeadingAsTitle: options?.firstHeadingAsTitle ?? false,
        defaultForegroundColor: options?.defaultForegroundColor ?? null,
        // CommonMark folds literal newlines by default. Opt into preserve
        // to keep them as Docs soft returns in ordinary paragraphs;
        // explicit Markdown hard breaks always remain soft returns.
        lineBreakMode: options?.lineBreakMode === 'preserve' ? 'preserve' : 'commonmark',
    };
    try {
        for (const token of tokens) {
            processToken(token, context);
        }
        finalizeFormatting(context);
        return {
            requests: [...context.insertRequests, ...context.formatRequests],
            warnings: collectWarnings(context),
        };
    }
    catch (error) {
        if (error instanceof MarkdownConversionError) {
            throw error;
        }
        throw new MarkdownConversionError(`Failed to convert markdown: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
}
// --- Token Processing ---
function processToken(token, context) {
    switch (token.type) {
        // Headings
        case 'heading_open':
            handleHeadingOpen(token, context);
            break;
        case 'heading_close':
            handleHeadingClose(context);
            break;
        // Paragraphs
        case 'paragraph_open':
            handleParagraphOpen(context);
            break;
        case 'paragraph_close':
            handleParagraphClose(context);
            break;
        // Text content
        case 'text':
            handleTextToken(token, context);
            break;
        case 'code_inline':
            handleCodeInlineToken(token, context);
            break;
        case 'image': {
            const alt = token.content || getAttr(token, 'alt') || 'image';
            const src = getAttr(token, 'src') || 'unknown URL';
            addWarning(context, `Dropped image "${alt}" (${src}) — the Docs API path does not support inline images from markdown; use the insertImage tool instead.`);
            break;
        }
        // Inline formatting
        case 'strong_open':
            context.formattingStack.push({ bold: true });
            break;
        case 'strong_close':
            popFormatting(context, 'bold');
            break;
        case 'em_open':
            context.formattingStack.push({ italic: true });
            break;
        case 'em_close':
            popFormatting(context, 'italic');
            break;
        case 's_open':
            context.formattingStack.push({ strikethrough: true });
            break;
        case 's_close':
            popFormatting(context, 'strikethrough');
            break;
        // Links
        case 'link_open': {
            const href = getLinkHref(token);
            const validation = validateLinkDestination(href);
            context.formattingStack.push({ link: validation.valid ? href : null });
            if (!validation.valid) {
                addWarning(context, `Dropped link destination "${String(href ?? '')}" because ${validation.reason}; retained its visible text as plain text.`);
            }
            break;
        }
        case 'link_close':
            popFormatting(context, 'link');
            break;
        // Lists
        case 'bullet_list_open':
            context.listStack.push({ type: 'bullet', level: context.listStack.length });
            break;
        case 'bullet_list_close':
            handleListClose(context);
            break;
        case 'ordered_list_open':
            context.listStack.push({ type: 'ordered', level: context.listStack.length });
            break;
        case 'ordered_list_close':
            handleListClose(context);
            break;
        case 'list_item_open':
            handleListItemOpen(context);
            break;
        case 'list_item_close':
            handleListItemClose(context);
            break;
        // Breaks
        case 'softbreak':
            if (context.inTableCell && context.tableState?.currentCell) {
                context.tableState.currentCell.text += context.lineBreakMode === 'commonmark' ? ' ' : '\u000B';
            }
            else {
                insertText(context.lineBreakMode === 'commonmark' ? ' ' : '\u000B', context);
            }
            break;
        case 'hardbreak':
            if (context.inTableCell && context.tableState?.currentCell) {
                context.tableState.currentCell.text += '\u000B';
            }
            else {
                insertText('\u000B', context);
            }
            break;
        // Inline container
        case 'inline':
            if (token.children) {
                for (const child of token.children) {
                    processToken(child, context);
                }
            }
            break;
        // Tables
        case 'table_open':
            context.tableState = { rows: [], currentRow: [], inHeader: false, currentCell: null };
            break;
        case 'thead_open':
            if (context.tableState)
                context.tableState.inHeader = true;
            break;
        case 'thead_close':
            if (context.tableState)
                context.tableState.inHeader = false;
            break;
        case 'tbody_open':
        case 'tbody_close':
            break;
        case 'tr_open':
            if (context.tableState)
                context.tableState.currentRow = [];
            break;
        case 'tr_close':
            if (context.tableState && context.tableState.currentRow.length > 0) {
                context.tableState.rows.push([...context.tableState.currentRow]);
                context.tableState.currentRow = [];
            }
            break;
        case 'th_open':
        case 'td_open': {
            if (context.tableState) {
                const cellStyle = getAttr(token, 'style');
                const alignment = parseAlignmentFromStyle(cellStyle);
                const { unhandled } = parseStyleDeclarations(cellStyle, { allowAlignment: true, allowRunFormatting: false });
                addUnhandledStyleWarnings(context, token.type === 'th_open' ? 'th' : 'td', unhandled);
                context.tableState.currentCell = {
                    text: '',
                    isHeader: context.tableState.inHeader || token.type === 'th_open',
                    textRanges: [],
                    alignment,
                };
                context.inTableCell = true;
            }
            break;
        }
        case 'th_close':
        case 'td_close':
            if (context.tableState?.currentCell) {
                context.tableState.currentRow.push(context.tableState.currentCell);
                context.tableState.currentCell = null;
            }
            context.inTableCell = false;
            break;
        case 'table_close':
            if (context.tableState) {
                handleTableClose(context.tableState, context);
                context.tableState = undefined;
                context.inTableCell = false;
            }
            break;
        // Code blocks
        case 'fence':
        case 'code_block':
            handleCodeBlockToken(token, context);
            break;
        // Horizontal rules
        case 'hr':
            handleHorizontalRule(context);
            break;
        case 'blockquote_open':
            context.paragraphFormattingStack.push({
                indentStart: 36,
                borderLeft: true,
            });
            break;
        case 'blockquote_close':
            context.paragraphFormattingStack.pop();
            break;
        case 'html_inline':
            if (/^<br\s*\/?\s*>$/i.test(token.content)) {
                handleTextToken({ content: '\u000B' }, context);
                break;
            }
            handleHtmlInlineToken(token, context);
            break;
        case 'html_block':
            handleHtmlBlockToken(token, context);
            break;
        default:
            if (token.content?.trim()) {
                addWarning(context, `Dropped unsupported markdown token "${token.type}" containing "${summarizeContent(token.content)}".`);
            }
            break;
    }
}
// --- Heading Handlers ---
function handleHeadingOpen(token, context) {
    const level = getHeadingLevel(token);
    if (level) {
        context.currentHeadingLevel = level;
        context.currentParagraphStart = context.currentIndex;
    }
}
function handleHeadingClose(context) {
    if (context.currentHeadingLevel && context.currentParagraphStart !== undefined) {
        // When firstHeadingAsTitle is enabled, the very first H1 becomes a TITLE.
        const useTitle = context.firstHeadingAsTitle && !context.titleConsumed && context.currentHeadingLevel === 1;
        if (useTitle) {
            context.titleConsumed = true;
        }
        context.paragraphRanges.push({
            startIndex: context.currentParagraphStart,
            endIndex: context.currentIndex,
            namedStyleType: useTitle ? 'TITLE' : `HEADING_${context.currentHeadingLevel}`,
        });
        insertText('\n', context);
        context.currentHeadingLevel = undefined;
        context.currentParagraphStart = undefined;
    }
}
// --- Horizontal Rule ---
function handleHorizontalRule(context) {
    if (!lastInsertEndsWithNewline(context)) {
        insertText('\n', context);
    }
    const start = context.currentIndex;
    insertText('\n', context);
    context.hrRanges.push({ startIndex: start, endIndex: context.currentIndex });
}
function handleHtmlInlineToken(token, context) {
    const parsed = parseRichHtmlTag(token.content);
    if (!parsed) {
        addWarning(context, `Dropped unsupported inline HTML "${summarizeContent(token.content)}".`);
        return;
    }
    const attrs = parseAttrs(parsed.attrs);
    if (parsed.selfClosing && parsed.tag !== 'br') {
        addWarning(context, `Dropped unsupported inline HTML <${parsed.tag}>.`);
        return;
    }
    if (parsed.closing) {
        switch (parsed.tag) {
            case 'u':
                popFormatting(context, 'underline');
                break;
            case 'mark':
                popFormatting(context, 'backgroundColor');
                break;
            case 'span': {
                const pushed = context.htmlSpanPushStack.pop();
                if (pushed)
                    popFormatting(context, 'richSpan');
                break;
            }
            case 'p':
            case 'div': {
                const pushed = context.htmlParagraphPushStack.pop();
                if (pushed)
                    context.paragraphFormattingStack.pop();
                break;
            }
            case 'blockquote':
                context.paragraphFormattingStack.pop();
                break;
            default:
                addWarning(context, `Ignored unsupported inline HTML tag </${parsed.tag}>; its text content was preserved where possible.`);
        }
        return;
    }
    switch (parsed.tag) {
        case 'u':
            context.formattingStack.push({ underline: true });
            break;
        case 'mark':
            context.formattingStack.push({ backgroundColor: '#FFF2CC' });
            break;
        case 'span': {
            const { formatting, unhandled } = parseStyleDeclarations(attrs.style);
            addUnhandledStyleWarnings(context, 'span', unhandled);
            if (hasFormatting(formatting)) {
                formatting.richSpan = true;
                context.formattingStack.push(formatting);
                context.htmlSpanPushStack.push(true);
            }
            else {
                context.htmlSpanPushStack.push(false);
            }
            break;
        }
        case 'p':
        case 'div': {
            const alignment = alignmentToDocs(attrs.align ?? '') ?? parseAlignmentFromStyle(attrs.style);
            const { unhandled } = parseStyleDeclarations(attrs.style, { allowAlignment: true, allowRunFormatting: false });
            addUnhandledStyleWarnings(context, parsed.tag, unhandled);
            if (alignment) {
                context.paragraphFormattingStack.push({ alignment });
                context.htmlParagraphPushStack.push(true);
            }
            else {
                context.htmlParagraphPushStack.push(false);
            }
            break;
        }
        case 'blockquote':
            context.paragraphFormattingStack.push({
                indentStart: 36,
                borderLeft: true,
            });
            break;
        case 'br':
            insertText('\u000B', context);
            break;
        default:
            addWarning(context, `Ignored unsupported inline HTML tag <${parsed.tag}>; its text content was preserved where possible.`);
    }
}
function handleHtmlBlockToken(token, context) {
    const content = token.content.trim();
    if (/^(?:<br\s*\/?\s*>)+$/i.test(content)) {
        handleParagraphOpen(context);
        insertText(content.replace(/<br\s*\/?\s*>/gi, '\u000B'), context);
        handleParagraphClose(context);
        return;
    }
    const match = content.match(/^<\s*(p|div|blockquote)\b([^>]*)>([\s\S]*)<\/\s*\1\s*>$/i);
    if (!match) {
        const tag = content.match(/^<\s*([a-z0-9]+)/i)?.[1]?.toLowerCase();
        addWarning(context, `Dropped unsupported HTML block${tag ? ` <${tag}>` : ''} containing "${summarizeContent(content)}".`);
        return;
    }
    const tag = match[1].toLowerCase();
    const attrs = parseAttrs(match[2]);
    const inner = match[3];
    let pushedParagraphFormatting = false;
    if (tag === 'blockquote') {
        context.paragraphFormattingStack.push({
            indentStart: 36,
            borderLeft: true,
        });
        pushedParagraphFormatting = true;
    }
    else {
        const alignment = alignmentToDocs(attrs.align ?? '') ?? parseAlignmentFromStyle(attrs.style);
        const { unhandled } = parseStyleDeclarations(attrs.style, { allowAlignment: true, allowRunFormatting: false });
        addUnhandledStyleWarnings(context, tag, unhandled);
        if (alignment) {
            context.paragraphFormattingStack.push({ alignment });
            pushedParagraphFormatting = true;
        }
    }
    const parser = createParser();
    for (const child of parser.parse(inner, {})) {
        processToken(child, context);
    }
    if (pushedParagraphFormatting) {
        context.paragraphFormattingStack.pop();
    }
}
function addWarning(context, warning) {
    // Deduplicate by message but keep a count so repeated drops of the same
    // construct are reported as "(N occurrences)" rather than collapsing to one.
    context.warningCounts.set(warning, (context.warningCounts.get(warning) ?? 0) + 1);
}
function collectWarnings(context) {
    const warnings = [];
    for (const [message, count] of context.warningCounts) {
        warnings.push(count > 1 ? `${message} (${count} occurrences)` : message);
    }
    return warnings;
}
function summarizeContent(content) {
    const normalized = content.replace(/\s+/g, ' ').trim();
    return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}
// --- Paragraph Handlers ---
function handleParagraphOpen(context) {
    if (context.listStack.length === 0) {
        context.currentParagraphStart = context.currentIndex;
    }
}
function handleParagraphClose(context) {
    // Track normal (non-list) paragraph ranges for spacing
    const paragraphStart = context.currentParagraphStart;
    if (!lastInsertEndsWithNewline(context)) {
        insertText('\n', context);
    }
    const currentListItem = getCurrentOpenListItem(context);
    if (currentListItem) {
        const paragraphEndIndex = lastInsertEndsWithNewline(context)
            ? context.currentIndex - 1
            : context.currentIndex;
        if (paragraphEndIndex > currentListItem.startIndex) {
            currentListItem.endIndex = paragraphEndIndex;
        }
    }
    // Record the range for normal paragraphs (not list items) so we can apply spacing later
    if (paragraphStart !== undefined && context.listStack.length === 0) {
        const paragraphRange = {
            startIndex: paragraphStart,
            endIndex: context.currentIndex,
        };
        const paragraphFormatting = mergeParagraphFormattingStack(context.paragraphFormattingStack);
        if (hasParagraphFormatting(paragraphFormatting)) {
            paragraphRange.formatting = paragraphFormatting;
        }
        context.normalParagraphRanges.push(paragraphRange);
    }
    context.currentParagraphStart = undefined;
}
// --- List Handlers ---
function handleListItemOpen(context) {
    if (context.listStack.length === 0) {
        throw new MarkdownConversionError('List item found outside of list context');
    }
    const currentList = context.listStack[context.listStack.length - 1];
    const itemStart = context.currentIndex;
    if (currentList.level > 0) {
        insertText('\t'.repeat(currentList.level), context);
    }
    const listItem = {
        startIndex: itemStart,
        rootList: context.listStack[0],
        nestingLevel: currentList.level,
        bulletPreset: currentList.type === 'ordered' ? 'NUMBERED_DECIMAL_ALPHA_ROMAN' : 'BULLET_DISC_CIRCLE_SQUARE',
        taskPrefixProcessed: false,
    };
    context.pendingListItems.push(listItem);
    context.openListItemStack.push(context.pendingListItems.length - 1);
}
function handleListItemClose(context) {
    const openIndex = context.openListItemStack.pop();
    if (openIndex === undefined)
        return;
    const listItem = context.pendingListItems[openIndex];
    if (listItem.endIndex === undefined) {
        const computedEndIndex = lastInsertEndsWithNewline(context)
            ? context.currentIndex - 1
            : context.currentIndex;
        if (computedEndIndex > listItem.startIndex) {
            listItem.endIndex = computedEndIndex;
        }
    }
    if (!lastInsertEndsWithNewline(context)) {
        insertText('\n', context);
    }
}
function handleListClose(context) {
    context.listStack.pop();
    // When a top-level list closes (stack becomes empty), record the range of the
    // last list item's paragraph so we can apply spaceBelow to it. This creates a
    // visible gap between the end of a list and the following content.
    if (context.listStack.length === 0) {
        // Find the last pending list item that has a valid endIndex
        for (let i = context.pendingListItems.length - 1; i >= 0; i--) {
            const item = context.pendingListItems[i];
            if (item.endIndex !== undefined && item.endIndex > item.startIndex) {
                context.listSpacingRanges.push({
                    startIndex: item.startIndex,
                    endIndex: item.endIndex,
                });
                break;
            }
        }
    }
}
// --- Text Handling ---
function handleTextToken(token, context) {
    let text = sanitizeInsertText(token.content, context);
    if (!text)
        return;
    // Intercept text when inside a table cell — collect into cell buffer
    if (context.inTableCell && context.tableState?.currentCell) {
        const cell = context.tableState.currentCell;
        const startIndex = cell.text.length;
        cell.text += text;
        const formatting = mergeFormattingStack(context.formattingStack);
        if (hasFormatting(formatting)) {
            cell.textRanges.push({ startIndex, endIndex: cell.text.length, formatting });
        }
        return;
    }
    const currentListItem = getCurrentOpenListItem(context);
    if (currentListItem && !currentListItem.taskPrefixProcessed) {
        currentListItem.taskPrefixProcessed = true;
        const taskPrefixMatch = text.match(/^\[( |x|X)\]\s+/);
        if (taskPrefixMatch) {
            currentListItem.bulletPreset = 'BULLET_CHECKBOX';
            text = text.slice(taskPrefixMatch[0].length);
            if (!text)
                return;
        }
    }
    const startIndex = context.currentIndex;
    const endIndex = startIndex + text.length;
    insertText(text, context);
    const currentFormatting = mergeFormattingStack(context.formattingStack);
    if (hasFormatting(currentFormatting)) {
        context.textRanges.push({ startIndex, endIndex, formatting: currentFormatting });
    }
}
function handleCodeInlineToken(token, context) {
    context.formattingStack.push({ code: true });
    handleTextToken(token, context);
    popFormatting(context, 'code');
}
function handleCodeBlockToken(token, context) {
    const normalizedContent = sanitizeInsertText(token.content.endsWith('\n')
        ? token.content.slice(0, -1)
        : token.content, context);
    const language = token.info?.trim() || undefined;
    // Ensure previous content ends with a newline before inserting the table
    if (context.insertRequests.length > 0 && !lastInsertEndsWithNewline(context)) {
        insertText('\n', context);
    }
    const tableStartIndex = context.currentIndex;
    // 1. Insert a 1x1 table (creates the table structure with an empty paragraph in the cell)
    const tableLocation = { index: tableStartIndex };
    if (context.tabId)
        tableLocation.tabId = context.tabId;
    context.insertRequests.push({
        insertTable: {
            location: tableLocation,
            rows: 1,
            columns: 1,
        },
    });
    // 2. Insert code text into the cell paragraph
    // For a 1x1 table at index N, the cell paragraph content starts at N + CELL_CONTENT_OFFSET
    const cellContentIndex = tableStartIndex + CELL_CONTENT_OFFSET;
    const textLength = normalizedContent.length;
    if (textLength > 0) {
        const cellLocation = { index: cellContentIndex };
        if (context.tabId)
            cellLocation.tabId = context.tabId;
        context.insertRequests.push({
            insertText: {
                location: cellLocation,
                text: normalizedContent,
            },
        });
    }
    // 3. Track the code block for table/text formatting in finalization
    context.codeBlockRanges.push({
        tableStartIndex,
        textStartIndex: cellContentIndex,
        textEndIndex: cellContentIndex + textLength,
        language,
    });
    // 4. Advance currentIndex past the entire table structure
    // Total table size = EMPTY_1x1_TABLE_SIZE + inserted text length
    context.currentIndex = tableStartIndex + EMPTY_1x1_TABLE_SIZE + textLength;
    // 5. Ensure a newline after the table for paragraph separation
    insertText('\n', context);
}
// --- Table Handler ---
//
// Google Docs API table index layout for an R×C table inserted at T:
//
//   T          → newline (auto-inserted before table)
//   T + 1      → table element
//   T + 2      → row[0]
//   T + 3      → cell[0][0]
//   T + 4      → paragraph in cell[0][0]  ← content insertion point
//   T + 5      → cell[0][1]  (for C > 1)
//   T + 6      → paragraph in cell[0][1]
//   ...
//   T + 2+C    → row[1]  (for R > 1)
//   ...
//   T + end    → table end
//
// Formulas (verified empirically via CELL_CONTENT_OFFSET and EMPTY_1x1_TABLE_SIZE):
//   cellContentIndex(T, r, c, C) = T + 4 + r * (1 + 2*C) + 2*c
//   emptyTableSize(R, C)         = 3 + R * (1 + 2*C)
function handleTableClose(tableState, context) {
    const rows = tableState.rows;
    if (rows.length === 0)
        return;
    const numRows = rows.length;
    const numCols = rows.reduce((max, row) => Math.max(max, row.length), 0);
    if (numCols === 0)
        return;
    // Ensure newline before table
    if (!lastInsertEndsWithNewline(context)) {
        insertText('\n', context);
    }
    const tableStartIndex = context.currentIndex;
    // Insert the table structure
    const tableLocation = { index: tableStartIndex };
    if (context.tabId)
        tableLocation.tabId = context.tabId;
    context.insertRequests.push({
        insertTable: {
            location: tableLocation,
            rows: numRows,
            columns: numCols,
        },
    });
    // Insert text into each cell, tracking cumulative offset from prior insertions
    let cumulativeTextLength = 0;
    for (let r = 0; r < numRows; r++) {
        for (let c = 0; c < numCols; c++) {
            const cell = rows[r]?.[c];
            if (!cell?.text)
                continue;
            const baseCellIndex = tableStartIndex + 4 + r * (1 + 2 * numCols) + 2 * c;
            const adjustedIndex = baseCellIndex + cumulativeTextLength;
            const cellLocation = { index: adjustedIndex };
            if (context.tabId)
                cellLocation.tabId = context.tabId;
            context.insertRequests.push({
                insertText: {
                    location: cellLocation,
                    text: sanitizeInsertText(cell.text, context),
                },
            });
            // Apply inline formatting (bold, italic, links, etc.) from within the cell
            for (const range of cell.textRanges) {
                const absStart = adjustedIndex + range.startIndex;
                const absEnd = adjustedIndex + range.endIndex;
                if (range.formatting.bold ||
                    range.formatting.italic ||
                    range.formatting.strikethrough ||
                    range.formatting.code ||
                    range.formatting.underline ||
                    range.formatting.foregroundColor ||
                    range.formatting.backgroundColor ||
                    range.formatting.fontSize ||
                    range.formatting.fontFamily) {
                    const styleReq = buildUpdateTextStyleRequest(absStart, absEnd, formattingToTextStyle(range.formatting), context.tabId);
                    if (styleReq)
                        context.formatRequests.push(styleReq.request);
                }
                if (range.formatting.link) {
                    const linkReq = buildUpdateTextStyleRequest(absStart, absEnd, { linkUrl: range.formatting.link }, context.tabId);
                    if (linkReq)
                        context.formatRequests.push(linkReq.request);
                }
            }
            // Bold all text in header cells
            if (cell.isHeader && cell.text.length > 0) {
                const headerStyleReq = buildUpdateTextStyleRequest(adjustedIndex, adjustedIndex + cell.text.length, { bold: true }, context.tabId);
                if (headerStyleReq)
                    context.formatRequests.push(headerStyleReq.request);
            }
            if (cell.alignment) {
                const alignmentReq = buildUpdateParagraphStyleRequest(adjustedIndex, adjustedIndex + cell.text.length, { alignment: cell.alignment }, context.tabId);
                if (alignmentReq)
                    context.formatRequests.push(alignmentReq.request);
            }
            cumulativeTextLength += cell.text.length;
        }
    }
    // Advance currentIndex past the full table (empty structure + all inserted text)
    const emptyTableSize = 3 + numRows * (1 + 2 * numCols);
    context.currentIndex = tableStartIndex + emptyTableSize + cumulativeTextLength;
    // Ensure newline after table
    insertText('\n', context);
}
// --- Insert Helper ---
function insertText(text, context) {
    text = sanitizeInsertText(text, context);
    if (!text) return;
    const location = { index: context.currentIndex };
    if (context.tabId) {
        location.tabId = context.tabId;
    }
    context.insertRequests.push({
        insertText: { location: location, text },
    });
    context.currentIndex += text.length;
}
// --- Formatting Stack ---
function mergeFormattingStack(stack) {
    const merged = {};
    for (const state of stack) {
        if (state.bold !== undefined)
            merged.bold = state.bold;
        if (state.italic !== undefined)
            merged.italic = state.italic;
        if (state.strikethrough !== undefined)
            merged.strikethrough = state.strikethrough;
        if (state.code !== undefined)
            merged.code = state.code;
        if (state.link !== undefined)
            merged.link = state.link;
        if (state.underline !== undefined)
            merged.underline = state.underline;
        if (state.foregroundColor !== undefined)
            merged.foregroundColor = state.foregroundColor;
        if (state.backgroundColor !== undefined)
            merged.backgroundColor = state.backgroundColor;
        if (state.fontSize !== undefined)
            merged.fontSize = state.fontSize;
        if (state.fontFamily !== undefined)
            merged.fontFamily = state.fontFamily;
        if (state.richSpan !== undefined)
            merged.richSpan = state.richSpan;
    }
    return merged;
}
function hasFormatting(formatting) {
    return (formatting.bold === true ||
        formatting.italic === true ||
        formatting.strikethrough === true ||
        formatting.code === true ||
        formatting.link !== undefined ||
        formatting.underline === true ||
        formatting.foregroundColor !== undefined ||
        formatting.backgroundColor !== undefined ||
        formatting.fontSize !== undefined ||
        formatting.fontFamily !== undefined);
}
function formattingToTextStyle(formatting) {
    return {
        bold: formatting.bold,
        italic: formatting.italic,
        underline: formatting.underline,
        strikethrough: formatting.strikethrough,
        fontFamily: formatting.code ? CODE_FONT_FAMILY : formatting.fontFamily,
        fontSize: formatting.fontSize,
        foregroundColor: formatting.code ? CODE_TEXT_HEX : formatting.foregroundColor,
        backgroundColor: formatting.code ? CODE_BACKGROUND_HEX : formatting.backgroundColor,
    };
}
function mergeParagraphFormattingStack(stack) {
    const merged = {};
    for (const state of stack) {
        if (state.alignment !== undefined)
            merged.alignment = state.alignment;
        if (state.indentStart !== undefined)
            merged.indentStart = state.indentStart;
        if (state.borderLeft !== undefined)
            merged.borderLeft = state.borderLeft;
    }
    return merged;
}
function hasParagraphFormatting(formatting) {
    return (formatting.alignment !== undefined ||
        formatting.indentStart !== undefined ||
        formatting.borderLeft === true);
}
function popFormatting(context, type) {
    for (let i = context.formattingStack.length - 1; i >= 0; i--) {
        if (context.formattingStack[i][type] !== undefined) {
            context.formattingStack.splice(i, 1);
            break;
        }
    }
}
// --- Finalization ---
function finalizeFormatting(context) {
    let baseColorRequest = null;
    const inlineTextStyleRequests = [];
    // Apply the document's default foreground color to the entire inserted range
    // so text has an explicit color value in Google Docs (fixes issue #14).
    // This goes first so intentional colors (code blocks, links) override it.
    if (context.defaultForegroundColor && context.currentIndex > context.startIndex) {
        const baseRange = {
            startIndex: context.startIndex,
            endIndex: context.currentIndex,
        };
        if (context.tabId) {
            baseRange.tabId = context.tabId;
        }
        baseColorRequest = {
            updateTextStyle: {
                range: baseRange,
                textStyle: {
                    foregroundColor: {
                        color: buildDefaultForegroundColorStyle(context.defaultForegroundColor),
                    },
                },
                fields: 'foregroundColor',
            },
        };
    }
    // Character-level formatting (bold, italic, strikethrough, code, links)
    for (const range of context.textRanges) {
        const rangeLocation = {
            startIndex: range.startIndex,
            endIndex: range.endIndex,
        };
        if (context.tabId) {
            rangeLocation.tabId = context.tabId;
        }
        if (range.formatting.bold ||
            range.formatting.italic ||
            range.formatting.strikethrough ||
            range.formatting.code ||
            range.formatting.underline ||
            range.formatting.foregroundColor ||
            range.formatting.backgroundColor ||
            range.formatting.fontSize ||
            range.formatting.fontFamily) {
            const styleRequest = buildUpdateTextStyleRequest(range.startIndex, range.endIndex, formattingToTextStyle(range.formatting), context.tabId);
            if (styleRequest) {
                inlineTextStyleRequests.push(styleRequest.request);
            }
        }
        if (range.formatting.link) {
            const linkRequest = buildUpdateTextStyleRequest(range.startIndex, range.endIndex, { linkUrl: range.formatting.link }, context.tabId);
            if (linkRequest) {
                inlineTextStyleRequests.push(linkRequest.request);
            }
        }
    }
    // Paragraph-level formatting (headings)
    for (const paraRange of context.paragraphRanges) {
        if (paraRange.namedStyleType) {
            const paraRequest = buildUpdateParagraphStyleRequest(paraRange.startIndex, paraRange.endIndex, { namedStyleType: paraRange.namedStyleType }, context.tabId);
            if (paraRequest) {
                context.formatRequests.push(paraRequest.request);
            }
        }
    }
    // Applying a named paragraph style after a direct text style clears the
    // direct color on heading runs in the live Docs API. Apply the base paint
    // after those paragraph styles, then restore intentional inline styles.
    if (baseColorRequest) {
        context.formatRequests.push(baseColorRequest);
    }
    context.formatRequests.push(...inlineTextStyleRequests);
    // Normal paragraph spacing (spaceBelow so paragraphs have visible gaps between them,
    // matching the visual separation expected from markdown-rendered paragraphs).
    // The default Google Docs NORMAL_TEXT style has 0pt spacing, so without this
    // paragraphs would appear crammed together with no gap.
    for (const normalRange of context.normalParagraphRanges) {
        const range = {
            startIndex: normalRange.startIndex,
            endIndex: normalRange.endIndex,
        };
        if (context.tabId) {
            range.tabId = context.tabId;
        }
        context.formatRequests.push({
            updateParagraphStyle: {
                range,
                paragraphStyle: {
                    spaceBelow: { magnitude: 8, unit: 'PT' },
                },
                fields: 'spaceBelow',
            },
        });
        if (normalRange.formatting) {
            const paraStyle = {};
            const fields = [];
            if (normalRange.formatting.alignment) {
                paraStyle.alignment = normalRange.formatting.alignment;
                fields.push('alignment');
            }
            if (normalRange.formatting.indentStart !== undefined) {
                paraStyle.indentStart = { magnitude: normalRange.formatting.indentStart, unit: 'PT' };
                fields.push('indentStart');
            }
            if (normalRange.formatting.borderLeft) {
                paraStyle.borderLeft = {
                    color: {
                        color: { rgbColor: { red: 0.75, green: 0.75, blue: 0.75 } },
                    },
                    width: { magnitude: 2, unit: 'PT' },
                    padding: { magnitude: 6, unit: 'PT' },
                    dashStyle: 'SOLID',
                };
                fields.push('borderLeft');
            }
            if (fields.length > 0) {
                context.formatRequests.push({
                    updateParagraphStyle: {
                        range,
                        paragraphStyle: paraStyle,
                        fields: fields.join(','),
                    },
                });
            }
        }
    }
    // List trailing spacing: apply spaceBelow to the last paragraph of each
    // top-level list so there is a visible gap between the list and the content
    // that follows it.
    for (const listRange of context.listSpacingRanges) {
        const range = {
            startIndex: listRange.startIndex,
            endIndex: listRange.endIndex,
        };
        if (context.tabId) {
            range.tabId = context.tabId;
        }
        context.formatRequests.push({
            updateParagraphStyle: {
                range,
                paragraphStyle: {
                    spaceBelow: { magnitude: 8, unit: 'PT' },
                },
                fields: 'spaceBelow',
            },
        });
    }
    // Code block table formatting (1x1 table with background + monospace text)
    for (const codeBlock of context.codeBlockRanges) {
        // The actual table element starts at tableStartIndex + 1 because insertTable
        // auto-inserts a preceding newline at tableStartIndex (see constants comment above).
        const tableStartLocation = { index: codeBlock.tableStartIndex + 1 };
        if (context.tabId)
            tableStartLocation.tabId = context.tabId;
        // Style the text inside the cell as monospace
        if (codeBlock.textEndIndex > codeBlock.textStartIndex) {
            const codeTextStyle = buildUpdateTextStyleRequest(codeBlock.textStartIndex, codeBlock.textEndIndex, { fontFamily: CODE_FONT_FAMILY }, context.tabId);
            if (codeTextStyle) {
                context.formatRequests.push(codeTextStyle.request);
            }
        }
        // Set cell background color to light gray
        const borderStyle = {
            color: { color: { rgbColor: CODE_BLOCK_BORDER_RGB } },
            width: { magnitude: 0.5, unit: 'PT' },
            dashStyle: 'SOLID',
        };
        context.formatRequests.push({
            updateTableCellStyle: {
                tableRange: {
                    tableCellLocation: {
                        tableStartLocation: tableStartLocation,
                        rowIndex: 0,
                        columnIndex: 0,
                    },
                    rowSpan: 1,
                    columnSpan: 1,
                },
                tableCellStyle: {
                    backgroundColor: { color: { rgbColor: CODE_BLOCK_BG_RGB } },
                    paddingTop: { magnitude: 8, unit: 'PT' },
                    paddingBottom: { magnitude: 8, unit: 'PT' },
                    paddingLeft: { magnitude: 12, unit: 'PT' },
                    paddingRight: { magnitude: 12, unit: 'PT' },
                    borderTop: borderStyle,
                    borderBottom: borderStyle,
                    borderLeft: borderStyle,
                    borderRight: borderStyle,
                },
                fields: 'backgroundColor,paddingTop,paddingBottom,paddingLeft,paddingRight,borderTop,borderBottom,borderLeft,borderRight',
            },
        });
    }
    // Horizontal rule styling (bottom border on empty paragraphs).
    //
    // The Google Docs REST API cannot insert a true native horizontal rule
    // (the `horizontalRule` ParagraphElement produced by Insert > Horizontal
    // line); that remains an open API limitation
    // (https://issuetracker.google.com/issues/152996327). A bottom border on
    // an empty paragraph is the closest achievable emulation.
    //
    // Color/weight are matched to Google's native rule, which renders at
    // #878787 (rgb 135/255) and 1pt thick — measured by rasterizing a PDF
    // export of a doc containing native rules. The previous value (0.75 grey,
    // #bfbfbf) rendered noticeably lighter than the real thing.
    for (const hrRange of context.hrRanges) {
        const range = {
            startIndex: hrRange.startIndex,
            endIndex: hrRange.endIndex,
        };
        if (context.tabId) {
            range.tabId = context.tabId;
        }
        context.formatRequests.push({
            updateParagraphStyle: {
                range,
                paragraphStyle: {
                    borderBottom: {
                        color: {
                            color: { rgbColor: HR_BORDER_RGB },
                        },
                        width: { magnitude: 1, unit: 'PT' },
                        padding: { magnitude: 6, unit: 'PT' },
                        dashStyle: 'SOLID',
                    },
                },
                fields: 'borderBottom',
            },
        });
    }
    const validListItems = context.pendingListItems
        .filter((item) => item.endIndex !== undefined && item.endIndex > item.startIndex)
        .sort((a, b) => a.startIndex - b.startIndex);
    // Apply each contiguous list from right to left. Creating bullets removes
    // leading tabs, so earlier lists retain their original document indices.
    const groups = [];
    for (const item of validListItems) {
        const group = groups.at(-1);
        if (group && group[0].rootList === item.rootList && item.startIndex <= group.at(-1).endIndex + 1) {
            group.push(item);
        } else {
            groups.push([item]);
        }
    }
    const location = (indices) => context.tabId ? { ...indices, tabId: context.tabId } : indices;
    const bullets = (startIndex, endIndex, bulletPreset) => {
        context.formatRequests.push({
            createParagraphBullets: { range: location({ startIndex, endIndex }), bulletPreset },
        });
    };
    for (const group of groups.reverse()) {
        const preset = group[0].bulletPreset;
        // Establish a single parent list ID across every paragraph before
        // assigning differing child presets. The parent ordinals then resume
        // the same list after each child.
        bullets(group[0].startIndex, group.at(-1).endIndex, preset);
        let removedTabs = 0;
        const children = [];
        for (const item of group) {
            const startIndex = item.startIndex - removedTabs;
            removedTabs += item.nestingLevel;
            if (item.bulletPreset !== preset) {
                const previous = children.at(-1);
                const child = { item, startIndex, endIndex: item.endIndex - removedTabs };
                if (previous && previous.at(-1).item.bulletPreset === item.bulletPreset &&
                    previous.at(-1).endIndex + 1 === startIndex) previous.push(child);
                else children.push([child]);
            }
        }
        for (const siblings of children.reverse()) {
            // A new preset on an attached paragraph can restyle the entire
            // underlying Docs list, including its ordered parents (#217).
            const childRange = location({ startIndex: siblings[0].startIndex, endIndex: siblings.at(-1).endIndex });
            context.formatRequests.push(
                { deleteParagraphBullets: { range: childRange } },
                // Docs preserves the old list indentation as paragraph style.
                // Clear it before the new list computes its indent from tabs.
                { updateParagraphStyle: { range: childRange, paragraphStyle: {}, fields: 'indentStart,indentFirstLine' } },
            );
            let restoredTabs = 0;
            for (const { item, startIndex } of [...siblings].reverse()) {
                if (!item.nestingLevel) continue;
                restoredTabs += item.nestingLevel;
                context.formatRequests.push({
                    insertText: { location: location({ index: startIndex }), text: '\t'.repeat(item.nestingLevel) },
                });
            }
            bullets(siblings[0].startIndex, siblings.at(-1).endIndex + restoredTabs, siblings[0].item.bulletPreset);
        }
    }
}
// --- Utility ---
function getCurrentOpenListItem(context) {
    const openIndex = context.openListItemStack[context.openListItemStack.length - 1];
    if (openIndex === undefined)
        return null;
    return context.pendingListItems[openIndex] ?? null;
}
function lastInsertEndsWithNewline(context) {
    const lastInsert = context.insertRequests[context.insertRequests.length - 1]?.insertText?.text;
    return Boolean(lastInsert && lastInsert.endsWith('\n'));
}
