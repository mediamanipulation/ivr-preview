/**
 * Tests to validate that webview HTML does not contain inline event handlers.
 * VS Code webview CSP blocks inline handlers (onclick, oninput, etc.),
 * so all interactivity must use addEventListener or event delegation.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

// We test against the compiled output since the source uses template literals
const extensionJs = fs.readFileSync(path.join(__dirname, '..', 'out', 'extension.js'), 'utf-8');

// Extract all HTML string literals that look like webview content
// We check the compiled JS for inline event handler patterns in HTML attributes

const INLINE_EVENT_ATTRS = [
  'onclick=',
  'oninput=',
  'onchange=',
  'onkeydown=',
  'onkeyup=',
  'onkeypress=',
  'onsubmit=',
  'onfocus=',
  'onblur=',
  'onmousedown=',
  'onmouseup=',
  'ondblclick=',
];

describe('Webview HTML Security', () => {
  it('should not contain inline event handlers in source', () => {
    const source = fs.readFileSync(path.join(__dirname, 'extension.ts'), 'utf-8');
    for (const attr of INLINE_EVENT_ATTRS) {
      const regex = new RegExp(`${attr}"`, 'gi');
      const matches = source.match(regex);
      assert.strictEqual(
        matches,
        null,
        `Found inline event handler '${attr}' in extension.ts (${matches?.length} occurrences). ` +
        `VS Code webview CSP blocks these. Use data-action attributes with event delegation instead.`
      );
    }
  });

  it('should not contain inline event handlers in compiled output', () => {
    for (const attr of INLINE_EVENT_ATTRS) {
      const regex = new RegExp(`${attr}"`, 'gi');
      const matches = extensionJs.match(regex);
      assert.strictEqual(
        matches,
        null,
        `Found inline event handler '${attr}' in compiled extension.js (${matches?.length} occurrences).`
      );
    }
  });

  it('should use data-action attributes for interactive elements', () => {
    const source = fs.readFileSync(path.join(__dirname, 'extension.ts'), 'utf-8');
    const dataActionCount = (source.match(/data-action="/g) || []).length;
    assert.ok(
      dataActionCount > 0,
      'Expected data-action attributes for event delegation but found none'
    );
  });

  it('should have event delegation listeners in each webview panel', () => {
    const source = fs.readFileSync(path.join(__dirname, 'extension.ts'), 'utf-8');
    // Each panel should have: document.addEventListener('click', ...)
    const delegationCount = (source.match(/document\.addEventListener\(['"]click['"]/g) || []).length;
    // We expect at least 3 panels: IVR Preview, SSML Reference, Prosody Demo
    // Helper Docs uses concatenated strings so the pattern is slightly different
    assert.ok(
      delegationCount >= 3,
      `Expected at least 3 event delegation listeners (one per panel), found ${delegationCount}`
    );
  });

  it('should have enableScripts:true on all webview panels', () => {
    const source = fs.readFileSync(path.join(__dirname, 'extension.ts'), 'utf-8');
    const panelCreations = (source.match(/createWebviewPanel/g) || []).length;
    const enableScripts = (source.match(/enableScripts:\s*true/g) || []).length;
    assert.strictEqual(
      panelCreations,
      enableScripts,
      `Found ${panelCreations} webview panels but only ${enableScripts} have enableScripts: true`
    );
  });
});
