// src/bridge/ask.js
//
// The ask window (src/background/bridge-ask.js opens it when no side panel is
// open): Lexi wants to use a site, or to do something Agent Mode would
// confirm. The question comes in the query string as bridge-ask.js's askView
// and goes in as text, never HTML: an element's name is the website's text.

import { MSG } from '../config.js';

const params = new URLSearchParams(location.search);
const id = params.get('id') || '';
const $ = (elementId) => document.getElementById(elementId);

let view = {};
try {
  view = JSON.parse(params.get('view') || '{}') || {};
} catch {
  view = {};
}

function answer(value) {
  for (const button of document.querySelectorAll('button')) button.disabled = true;
  chrome.runtime.sendMessage({ type: MSG.BRIDGE_ASK_ANSWER, id, answer: value }).finally(() => window.close());
}

$('question').textContent = view.question || 'Lexi is asking';
for (const key of ['element', 'typed']) {
  if (view[key]) {
    $(key).textContent = view[key];
    $(key).hidden = false;
  }
}
$('about').textContent = view.about || '';

// The buttons keep their ids (#allow, #always, #deny) by answer.
const BUTTON_IDS = { once: 'allow', always: 'always', no: 'deny' };
for (const choice of view.choices || []) {
  const button = $(BUTTON_IDS[choice.answer]);
  if (!button) continue;
  button.textContent = choice.label;
  button.hidden = false;
  button.addEventListener('click', () => answer(choice.answer));
}
document.title = $('question').textContent;
