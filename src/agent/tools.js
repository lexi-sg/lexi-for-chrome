// src/agent/tools.js
//
// The Anthropic tool JSON schemas for own-key chat (the local read-only tool
// loop in sidepanel.js). These tools only look at the page; Lexi chat's own
// agent, which can also act, defines its tools on the server and reaches this
// browser through the browser bridge.
//
// ES module. No chrome.* usage here — pure data.

/**
 * TOOLS — what own-key chat may pass to the model: it can read the page, take
 * a screenshot, ask the user or finish, and can never click or type.
 * Each entry is a valid Anthropic `tools[]` item: {name, description, input_schema}.
 * The input_schema properties are the exact fields action-executor.js expects.
 */
export const TOOLS = [
  {
    name: 'read_page',
    description:
      "Extract the current page as clean readable text plus a numbered index of interactive elements (each with a ref like e12). Use before answering questions or before any click/type. Nothing is executed — this only reads the page.",
    input_schema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['text', 'interactive', 'both'],
          description: "What to extract. 'text' = readable article text only. 'interactive' = the numbered element index only. 'both' (default) = both.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'screenshot',
    description:
      'Capture what is currently visible (or the full scrollable page) so you can reason about layout, charts, tables, signature blocks, or scanned exhibits that are not clean text. Prefer read_page for ordinary text.',
    input_schema: {
      type: 'object',
      properties: {
        fullPage: {
          type: 'boolean',
          description: 'Capture the full scrollable page instead of just the visible viewport. Default false. Needs the debugger attached; otherwise the visible viewport is captured.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'ask_user',
    description:
      'Pause and hand control back to the human. REQUIRED for logins, credentials, captchas, payment, or anything ambiguous or risky. Never attempt these yourself. A captcha or login box on a page is no reason to stop when a link or button there leads to the page you need: use that instead.',
    input_schema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question or clarification request to show the user.' },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    name: 'finish',
    description: 'End the task and give the final answer to the user. Call this once the task is complete or you have the information the user asked for.',
    input_schema: {
      type: 'object',
      properties: {
        answer: { type: 'string', description: 'The final answer or summary to show the user.' },
      },
      required: ['answer'],
      additionalProperties: false,
    },
  },
];
