// playwright.config.js
//
// The default test run (scripts/run-e2e.sh → `npx playwright test`) exercises
// ONLY the full-build end-to-end suite in test/e2e.spec.js (6 tests). The
// chat-only lite verification lives in test/lite.spec.js and is opt-in behind
// the LEXI_LITE env var (scripts/run-lite-e2e.sh sets it) so it never changes
// the full suite's test count. The hermetic account-mode + product-chat suite
// (mocked backend, no ANTHROPIC_API_KEY/staging creds needed) lives in
// test/account-mode.spec.js and is opt-in behind LEXI_ACCOUNT_MODE for the
// same reason. The runtime channel-switch suite (server-flippable
// prod/staging resolution via GET /api/extension/runtime-config) lives in
// test/channel-config.spec.js and is opt-in behind LEXI_CHANNEL for the same
// reason. The Agent Mode activity-timeline suite (mock model, loopback
// fixture) lives in test/agent-activity.spec.js behind LEXI_AGENT_ACTIVITY.
//
// Discovery is switched by testMatch rather than testDir so all spec files can
// live side-by-side in test/ without one leaking into another's run.
'use strict';

const isLite = !!process.env.LEXI_LITE;
const isAccountMode = !!process.env.LEXI_ACCOUNT_MODE;
const isChannel = !!process.env.LEXI_CHANNEL;
// Hermetic Agent Mode tool suite (find_text, wait_for, select_option, run
// scope, sign-in/CAPTCHA hand-over) — test/agent-tools.spec.js, opt-in behind
// LEXI_AGENT_TOOLS for the same reason.
const isAgentTools = !!process.env.LEXI_AGENT_TOOLS;
// Browser bridge suite (Lexi's server-side chat driving a tab, against a mock
// backend) — test/bridge.spec.js, opt-in behind LEXI_BRIDGE.
const isBridge = !!process.env.LEXI_BRIDGE;
const isAgentActivity = !!process.env.LEXI_AGENT_ACTIVITY;

module.exports = {
  testDir: './test',
  testMatch: isBridge
    ? /bridge\.spec\.js$/
    : isAgentTools
    ? /agent-tools\.spec\.js$/
    : isAgentActivity
    ? /agent-activity\.spec\.js$/
    : isChannel
    ? /channel-config\.spec\.js$/
    : isAccountMode
      ? /account-mode\.spec\.js$/
      : isLite
        ? /lite\.spec\.js$/
        : /e2e\.spec\.js$/,
};
