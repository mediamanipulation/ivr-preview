import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import Handlebars from 'handlebars';

import {
  PollyClient,
  SynthesizeSpeechCommand,
  Engine,
  LanguageCode,
  OutputFormat,
  VoiceId,
  TextType,
} from '@aws-sdk/client-polly';

// ─── Types ────────────────────────────────────────────────────────────────────

interface IvrConfig {
  payloadFile: string;
  helpersFile: string | string[];
  region: string;
  voiceId: string;
  engine: string;
  languageCode: string;
  accessKeyId: string;
  secretAccessKey: string;
  ssmlAutoDetect: boolean;
  wrapInSpeakTags: boolean;
  showRenderedScript: boolean;
}

type PreviewMode = 'document' | 'selection' | 'all-languages';

interface LangBlock {
  langCode: string;
  content: string;
}

interface SynthesizedLangBlock extends LangBlock {
  voiceId: string;
  base64Audio: string;
}

// ─── Default voice per language (used when synthesizing lang blocks) ──────────

const DEFAULT_LANG_VOICES: Record<string, { voiceId: string; engine: string }> = {
  'en-US': { voiceId: 'Matthew', engine: 'neural' },
  'es-US': { voiceId: 'Lupe', engine: 'neural' },
  'en-GB': { voiceId: 'Amy', engine: 'neural' },
};

// ─── Module-level panel cache (one panel at a time) ───────────────────────────

let previewPanel: vscode.WebviewPanel | undefined;
let statusBarItem: vscode.StatusBarItem;

// ─── Activation ──────────────────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext) {
  // Status bar: shows current voice, click to change
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'ivrPreview.pickVoice';
  updateStatusBar();
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // Watch config changes to update status bar
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('ivrPreview')) {
        updateStatusBar();
      }
    })
  );

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand('ivrPreview.previewDocument', () =>
      runPreview(context, 'document')
    ),
    vscode.commands.registerCommand('ivrPreview.previewSelection', () =>
      runPreview(context, 'selection')
    ),
    vscode.commands.registerCommand('ivrPreview.showRendered', () =>
      showRenderedOnly(context)
    ),
    vscode.commands.registerCommand('ivrPreview.pickVoice', () =>
      pickVoice()
    ),
    vscode.commands.registerCommand('ivrPreview.reloadPayload', () => {
      vscode.window.showInformationMessage('IVR Preview: Payload and helpers will be reloaded on next preview.');
    }),
    vscode.commands.registerCommand('ivrPreview.ssmlReference', () =>
      showSsmlReference(context)
    ),
    vscode.commands.registerCommand('ivrPreview.prosodyDemo', () =>
      showProsodyDemo(context)
    ),
    vscode.commands.registerCommand('ivrPreview.helperDocs', () =>
      showHelperDocs(context)
    ),
    vscode.commands.registerCommand('ivrPreview.previewAllLanguages', () =>
      runMultiLangPreview(context)
    )
  );
}

export function deactivate() {
  previewPanel?.dispose();
}

// ─── Status Bar ──────────────────────────────────────────────────────────────

function updateStatusBar() {
  const cfg = getConfig();
  statusBarItem.text = `$(unmute) IVR: ${cfg.voiceId} (${cfg.engine})`;
  statusBarItem.tooltip = 'IVR Preview — Click to change voice';
}

// ─── Voice Picker ─────────────────────────────────────────────────────────────

const NEURAL_VOICES: vscode.QuickPickItem[] = [
  { label: 'Joanna', description: 'Neural · en-US · Female' },
  { label: 'Matthew', description: 'Neural · en-US · Male' },
  { label: 'Ruth', description: 'Neural · en-US · Female' },
  { label: 'Stephen', description: 'Neural · en-US · Male' },
  { label: 'Ivy', description: 'Neural · en-US · Female (child)' },
  { label: 'Kevin', description: 'Neural · en-US · Male (child)' },
  { label: 'Kendra', description: 'Neural · en-US · Female' },
  { label: 'Kimberly', description: 'Neural · en-US · Female' },
  { label: 'Salli', description: 'Neural · en-US · Female' },
  { label: 'Joey', description: 'Neural · en-US · Male' },
  { label: 'Justin', description: 'Neural · en-US · Male' },
  { label: 'Lupe', description: 'Neural · es-US · Female' },
  { label: 'Pedro', description: 'Neural · es-US · Male' },
  { label: 'Amy', description: 'Neural · en-GB · Female' },
  { label: 'Brian', description: 'Neural · en-GB · Male' },
  { label: 'Emma', description: 'Neural · en-GB · Female' },
];

async function pickVoice() {
  const cfg = getConfig();
  const pick = await vscode.window.showQuickPick(NEURAL_VOICES, {
    title: 'IVR Preview — Select Polly Voice',
    placeHolder: `Current: ${cfg.voiceId}`,
  });

  if (pick) {
    await vscode.workspace
      .getConfiguration('ivrPreview')
      .update('aws.voiceId', pick.label, vscode.ConfigurationTarget.Workspace);
    updateStatusBar();
    vscode.window.showInformationMessage(`IVR Preview: Voice set to ${pick.label}`);
  }
}

// ─── Config Helper ────────────────────────────────────────────────────────────

function getConfig(): IvrConfig {
  const c = vscode.workspace.getConfiguration('ivrPreview');
  return {
    payloadFile: c.get('payloadFile', './ivr-payload.json'),
    helpersFile: c.get('helpersFile', ''),
    region: c.get('aws.region', 'us-east-1'),
    voiceId: c.get('aws.voiceId', 'Joanna'),
    engine: c.get('aws.engine', 'neural'),
    languageCode: c.get('aws.languageCode', 'en-US'),
    accessKeyId: c.get('aws.accessKeyId', ''),
    secretAccessKey: c.get('aws.secretAccessKey', ''),
    ssmlAutoDetect: c.get('ssmlAutoDetect', true),
    wrapInSpeakTags: c.get('wrapInSpeakTags', false),
    showRenderedScript: c.get('showRenderedScript', true),
  };
}

// ─── Workspace Root ───────────────────────────────────────────────────────────

function getWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

// ─── Payload Loader ───────────────────────────────────────────────────────────

function loadPayload(cfg: IvrConfig, workspaceRoot: string): Record<string, unknown> {
  const payloadPath = path.resolve(workspaceRoot, cfg.payloadFile);
  try {
    const raw = fs.readFileSync(payloadPath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    vscode.window.showWarningMessage(
      `IVR Preview: Could not load payload at ${payloadPath}. Using empty payload. (${(err as Error).message})`
    );
    return {};
  }
}

// ─── Helpers Loader ───────────────────────────────────────────────────────────

function loadHelpers(cfg: IvrConfig, workspaceRoot: string, hbs: typeof Handlebars): void {
  if (!cfg.helpersFile) return;

  const helpersPath = path.resolve(workspaceRoot, cfg.helpersFile);

  try {
    // Clear require cache so edits to helpers are picked up each time
    delete require.cache[require.resolve(helpersPath)];
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const helpers = require(helpersPath);

    if (typeof helpers === 'function') {
      // Pattern A: module.exports = (Handlebars) => { Handlebars.registerHelper(...) }
      helpers(hbs);
    } else if (helpers && typeof helpers === 'object') {
      // Pattern B: module.exports = { helperName: fn, ... }
      for (const [name, fn] of Object.entries(helpers)) {
        if (typeof fn === 'function') {
          const original = fn as (...args: unknown[]) => unknown;
          hbs.registerHelper(name, function (this: unknown, ...args: unknown[]) {
            const result = original.apply(this, args);
            // Wrap string results in SafeString so SSML tags are not HTML-escaped
            if (typeof result === 'string') {
              return new hbs.SafeString(result);
            }
            return result;
          });
        }
      }
    } else {
      vscode.window.showWarningMessage(
        `IVR Preview: helpers file must export an object or function. Got: ${typeof helpers}`
      );
    }
  } catch (err) {
    vscode.window.showWarningMessage(
      `IVR Preview: Could not load helpers at ${helpersPath}. (${(err as Error).message})`
    );
  }
}

// ─── HBS Renderer ─────────────────────────────────────────────────────────────

function renderTemplate(
  rawText: string,
  payload: Record<string, unknown>,
  cfg: IvrConfig,
  workspaceRoot: string
): string | null {
  const hbs = Handlebars.create();
  loadHelpers(cfg, workspaceRoot, hbs);

  // Preprocess: convert {{#lang "xx-XX"}}...{{/lang}} into comment markers
  // BEFORE Handlebars compiles, so no helper registration is needed
  let preprocessed = rawText.replace(
    /\{\{#lang\s+["']([^"']+)["']\s*\}\}/g,
    '<!--LANG:$1-->'
  );
  preprocessed = preprocessed.replace(
    /\{\{\/lang\}\}/g,
    '<!--/LANG-->'
  );

  try {
    const template = hbs.compile(preprocessed);
    let rendered = template(payload);

    // Optionally wrap in SSML speak tags
    if (cfg.wrapInSpeakTags && !rendered.trim().startsWith('<speak>')) {
      rendered = `<speak>${rendered}</speak>`;
    }

    return rendered;
  } catch (err) {
    vscode.window.showErrorMessage(`IVR Preview: Handlebars render error — ${(err as Error).message}`);
    return null;
  }
}

// ─── Polly Synthesizer ────────────────────────────────────────────────────────

function normalizeSsml(ssml: string): string {
  // Polly supports SSML 1.0 tags. Convert paragraph tags to sentence tags.
  return ssml
    .replace(/<p>/gi, '<s>')
    .replace(/<\/p>/gi, '</s>')
    .replace(/<s>\s*<s>/gi, '<s>')
    .replace(/<\/s>\s*<\/s>/gi, '</s>');
}

// ─── Language Block Extraction ───────────────────────────────────────────────

function extractLangBlocks(rendered: string): LangBlock[] {
  const blocks: LangBlock[] = [];
  const re = /<!--LANG:([\w-]+)-->([\s\S]*?)<!--\/LANG-->/g;
  let match;
  while ((match = re.exec(rendered)) !== null) {
    blocks.push({ langCode: match[1], content: match[2].trim() });
  }
  return blocks;
}

function hasLangBlocks(rendered: string): boolean {
  return /<!--LANG:[\w-]+-->/.test(rendered);
}

// ─── Polly Synthesizer ────────────────────────────────────────────────────────

async function synthesize(renderedText: string, cfg: IvrConfig): Promise<Buffer | null> {
  const pollyClientConfig: ConstructorParameters<typeof PollyClient>[0] = {
    region: cfg.region,
  };

  if (cfg.accessKeyId && cfg.secretAccessKey) {
    pollyClientConfig.credentials = {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    };
  }

  const polly = new PollyClient(pollyClientConfig);

  // Detect SSML — strip BOM, lang-block comment markers, and whitespace.
  // Without this, bilingual templates rendered with {{#lang}} blocks leave
  // <!--LANG:xx-XX--> markers in front of <speak>, defeating auto-detect and
  // causing Polly to pronounce the raw SSML tags.
  let stripped = renderedText
    .replace(/^\uFEFF/, '')
    .replace(/<!--LANG:[\w-]+-->/g, '')
    .replace(/<!--\/LANG-->/g, '')
    .trim();
  // If multiple <speak> blocks remain (multi-lang), keep only the first.
  const speakMatch = stripped.match(/<speak[\s>][\s\S]*?<\/speak>/i);
  if (speakMatch) stripped = speakMatch[0];
  const isSSML = cfg.ssmlAutoDetect && /^<speak[\s>]/i.test(stripped);
  const textToSend = isSSML ? normalizeSsml(stripped) : renderedText;

  console.log(`[IVR Preview] SSML detected: ${isSSML}, starts with: ${JSON.stringify(stripped.substring(0, 20))}`);
  console.log(`[IVR Preview] Full SSML text:\n${isSSML ? textToSend : renderedText}`);

  const command = new SynthesizeSpeechCommand({
    Text: textToSend,
    TextType: (isSSML ? 'ssml' : 'text') as TextType,
    VoiceId: cfg.voiceId as VoiceId,
    Engine: cfg.engine as Engine,
    OutputFormat: 'mp3' as OutputFormat,
    LanguageCode: cfg.languageCode as LanguageCode,
  });

  try {
    const response = await polly.send(command);

    if (!response.AudioStream) {
      throw new Error('Polly returned no audio stream.');
    }

    const chunks: Uint8Array[] = [];
    for await (const chunk of response.AudioStream as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (err) {
    const msg = (err as Error).message;
    const awsErr = err as Record<string, unknown>;
    console.error(`[IVR Preview] Polly error:`, JSON.stringify({
      message: msg,
      name: awsErr.name,
      Code: awsErr.Code,
      $metadata: awsErr.$metadata,
    }, null, 2));
    console.error(`[IVR Preview] Text sent (${textToSend.length} chars):\n${textToSend}`);

    if (msg.includes('credential') || msg.includes('security token') || msg.includes('Access')) {
      vscode.window.showErrorMessage(
        `IVR Preview: AWS credentials error. Set ivrPreview.aws.accessKeyId / secretAccessKey in settings, or configure your AWS CLI profile. (${msg})`
      );
    } else if (msg.includes('TextLengthExceededException')) {
      vscode.window.showErrorMessage(
        'IVR Preview: Text too long for a single Polly request (max 3000 chars for standard, 100k SSML bytes). Try selecting a smaller section.'
      );
    } else {
      vscode.window.showErrorMessage(`IVR Preview: Polly synthesis failed — ${msg}`);
    }
    return null;
  }
}

// ─── Show Rendered Only (no audio) ───────────────────────────────────────────

async function showRenderedOnly(context: vscode.ExtensionContext) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showErrorMessage('IVR Preview: No active editor.');
    return;
  }

  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('IVR Preview: No workspace folder open.');
    return;
  }

  const cfg = getConfig();
  const rawText = editor.document.getText();
  const payload = loadPayload(cfg, workspaceRoot);
  const rendered = renderTemplate(rawText, payload, cfg, workspaceRoot);
  if (!rendered) return;

  openOrReusePanel(context, null, rendered, cfg);
}

// ─── Main Preview Runner ──────────────────────────────────────────────────────

async function runPreview(context: vscode.ExtensionContext, mode: PreviewMode) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showErrorMessage('IVR Preview: No active editor.');
    return;
  }

  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('IVR Preview: No workspace folder open.');
    return;
  }

  // Get raw text
  let rawText: string;
  if (mode === 'selection') {
    const sel = editor.selection;
    if (sel.isEmpty) {
      vscode.window.showWarningMessage('IVR Preview: Nothing selected. Highlight text to preview a section.');
      return;
    }
    rawText = editor.document.getText(sel);
  } else {
    rawText = editor.document.getText();
  }

  const cfg = getConfig();

  // Render HBS
  const payload = loadPayload(cfg, workspaceRoot);
  const rendered = renderTemplate(rawText, payload, cfg, workspaceRoot);
  if (!rendered) return;

  // If the template contains {{#lang}} blocks, route to the multi-language
  // preview so each block is synthesized individually with its own voice.
  // Otherwise the LANG comment markers prevent SSML auto-detection and Polly
  // ends up reading the raw <speak> tags aloud.
  if (hasLangBlocks(rendered)) {
    await runMultiLangPreview(context);
    return;
  }

  // Synthesize
  let audioBuffer: Buffer | null = null as Buffer | null;
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `IVR Preview: Synthesizing with Polly (${cfg.voiceId}, ${cfg.engine})…`,
      cancellable: false,
    },
    async () => {
      audioBuffer = await synthesize(rendered, cfg);
    }
  );

  if (!audioBuffer) return;

  const base64 = audioBuffer.toString('base64');
  openOrReusePanel(context, base64, rendered, cfg, mode);
}

// ─── Multi-Language Preview Runner ───────────────────────────────────────────

async function runMultiLangPreview(context: vscode.ExtensionContext) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showErrorMessage('IVR Preview: No active editor.');
    return;
  }

  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('IVR Preview: No workspace folder open.');
    return;
  }

  const cfg = getConfig();
  const rawText = editor.document.getText();
  const payload = loadPayload(cfg, workspaceRoot);
  const rendered = renderTemplate(rawText, payload, cfg, workspaceRoot);
  if (!rendered) return;

  const blocks = extractLangBlocks(rendered);
  if (blocks.length === 0) {
    vscode.window.showWarningMessage(
      'IVR Preview: No {{#lang}} blocks found. Use {{#lang "en-US"}}...{{/lang}} to define language sections.'
    );
    return;
  }

  // Synthesize each language block with its default voice
  const synthesized: SynthesizedLangBlock[] = [];

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'IVR Preview: Synthesizing all languages…',
      cancellable: false,
    },
    async (progress) => {
      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        const langVoice = DEFAULT_LANG_VOICES[block.langCode] || { voiceId: cfg.voiceId, engine: cfg.engine };

        progress.report({
          message: `${block.langCode} — ${langVoice.voiceId} (${i + 1}/${blocks.length})`,
          increment: (100 / blocks.length),
        });

        const blockCfg: IvrConfig = {
          ...cfg,
          voiceId: langVoice.voiceId,
          engine: langVoice.engine,
          languageCode: block.langCode,
        };

        const audioBuffer = await synthesize(block.content, blockCfg);
        if (audioBuffer) {
          synthesized.push({
            ...block,
            voiceId: langVoice.voiceId,
            base64Audio: audioBuffer.toString('base64'),
          });
        }
      }
    }
  );

  if (synthesized.length === 0) {
    vscode.window.showErrorMessage('IVR Preview: All language blocks failed to synthesize.');
    return;
  }

  openOrReusePanel(context, null, rendered, cfg, 'all-languages', synthesized);
}

// ─── Webview Panel ────────────────────────────────────────────────────────────

function openOrReusePanel(
  context: vscode.ExtensionContext,
  base64Audio: string | null,
  renderedText: string,
  cfg: IvrConfig,
  mode?: PreviewMode,
  langBlocks?: SynthesizedLangBlock[]
) {
  if (previewPanel) {
    previewPanel.reveal(vscode.ViewColumn.Beside);
  } else {
    previewPanel = vscode.window.createWebviewPanel(
      'ivrPreview',
      '🔊 IVR Preview',
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    previewPanel.onDidDispose(() => {
      previewPanel = undefined;
    }, null, context.subscriptions);
  }

  if (mode === 'all-languages' && langBlocks?.length) {
    previewPanel.webview.html = buildMultiLangWebviewHtml(langBlocks, cfg);
  } else {
    previewPanel.webview.html = buildWebviewHtml(base64Audio, renderedText, cfg, mode);
  }
}

// ─── Webview HTML ─────────────────────────────────────────────────────────────

function buildWebviewHtml(
  base64Audio: string | null,
  renderedText: string,
  cfg: IvrConfig,
  mode?: PreviewMode
): string {
  // Strip {{#lang}} comment markers so SSML auto-detect & transcript work
  // even when the renderer leaves <!--LANG:xx-XX--> wrappers around <speak>.
  const cleanedText = renderedText
    .replace(/<!--LANG:[\w-]+-->/g, '')
    .replace(/<!--\/LANG-->/g, '')
    .trim();
  const isSSML = cfg.ssmlAutoDetect && cleanedText.startsWith('<speak>');
  const modeLabel = mode === 'selection' ? 'Selection' : mode === 'document' ? 'Full Document' : 'Rendered';
  const transcript = isSSML ? ssmlToTranscript(cleanedText) : cleanedText;
  const charCount = renderedText.length;
  const wordCount = transcript.split(/\s+/).filter(Boolean).length;

  // Escape for safe HTML display
  const safeText = escapeHtml(transcript);

  const audioSection = base64Audio
    ? `
    <div class="section-label">Playback</div>
    <div class="audio-wrap">
      <audio id="player" controls autoplay>
        <source src="data:audio/mpeg;base64,${base64Audio}" type="audio/mpeg" />
        Your browser does not support audio playback.
      </audio>
    </div>
    <div class="controls">
      <button onclick="document.getElementById('player').currentTime=0; document.getElementById('player').play()">⏮ Restart</button>
      <button onclick="adjustRate(-0.25)">🐢 Slower</button>
      <button onclick="adjustRate(0.25)">🐇 Faster</button>
      <span id="rate-display" class="rate-badge">1.0×</span>
    </div>`
    : `<div class="no-audio">📄 Rendered script only — no audio synthesized.</div>`;

  const scriptSection = cfg.showRenderedScript
    ? `
    <div class="section-label">
      Rendered Script
      <span class="copy-btn" onclick="copyScript()">📋 Copy</span>
    </div>
    <div class="transcript ${isSSML ? 'ssml' : ''}" id="script">${safeText}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>IVR Preview</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: var(--vscode-font-family, -apple-system, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      padding: 20px;
      line-height: 1.5;
    }

    .card {
      max-width: 680px;
      margin: 0 auto;
      border: 1px solid var(--vscode-panel-border, #444);
      border-radius: 10px;
      overflow: hidden;
    }

    .card-header {
      background: var(--vscode-titleBar-activeBackground, #2d2d2d);
      padding: 14px 18px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .card-header h2 {
      font-size: 14px;
      font-weight: 600;
      color: var(--vscode-titleBar-activeForeground, #fff);
    }

    .badge-row {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }

    .badge {
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 4px;
      background: var(--vscode-badge-background, #444);
      color: var(--vscode-badge-foreground, #ccc);
    }

    .badge.ssml { background: #4a3f1a; color: #f0c060; }
    .badge.neural { background: #1a3a4a; color: #60c0f0; }
    .badge.mode { background: #1a4a2a; color: #60d080; }

    .card-body {
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }

    .section-label {
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 1.2px;
      color: var(--vscode-descriptionForeground, #888);
      margin-bottom: 6px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .audio-wrap audio {
      width: 100%;
      accent-color: var(--vscode-textLink-foreground, #4ec9b0);
    }

    .controls {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 4px;
    }

    .controls button {
      font-size: 12px;
      padding: 4px 10px;
      border: 1px solid var(--vscode-button-border, #555);
      border-radius: 4px;
      background: var(--vscode-button-secondaryBackground, #3a3a3a);
      color: var(--vscode-button-secondaryForeground, #ccc);
      cursor: pointer;
    }

    .controls button:hover {
      background: var(--vscode-button-secondaryHoverBackground, #4a4a4a);
    }

    .rate-badge {
      font-size: 12px;
      font-weight: 600;
      color: var(--vscode-textLink-foreground, #4ec9b0);
    }

    .transcript {
      background: var(--vscode-input-background, #1e1e1e);
      border: 1px solid var(--vscode-input-border, #3c3c3c);
      border-radius: 6px;
      padding: 14px;
      font-size: 13px;
      line-height: 1.7;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 360px;
      overflow-y: auto;
      font-family: var(--vscode-editor-font-family, 'Courier New', monospace);
    }

    .transcript.ssml {
      border-left: 3px solid #f0c060;
    }

    .meta-row {
      display: flex;
      gap: 16px;
      font-size: 12px;
      color: var(--vscode-descriptionForeground, #888);
    }

    .meta-row span strong {
      color: var(--vscode-foreground);
    }

    .no-audio {
      text-align: center;
      color: var(--vscode-descriptionForeground, #888);
      padding: 12px;
      font-style: italic;
    }

    .copy-btn {
      cursor: pointer;
      font-size: 11px;
      color: var(--vscode-textLink-foreground, #4ec9b0);
      text-transform: none;
      letter-spacing: 0;
      font-weight: normal;
    }

    .copy-btn:hover { text-decoration: underline; }

    .toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      background: var(--vscode-notificationCenterHeader-background, #2d2d2d);
      color: var(--vscode-foreground);
      border: 1px solid var(--vscode-panel-border, #444);
      padding: 8px 14px;
      border-radius: 6px;
      font-size: 12px;
      opacity: 0;
      transition: opacity 0.3s;
      pointer-events: none;
    }

    .toast.show { opacity: 1; }
  </style>
</head>
<body>
  <div class="card">
    <div class="card-header">
      <h2>🔊 IVR Preview</h2>
      <div class="badge-row">
        <span class="badge mode">${modeLabel}</span>
        <span class="badge ${cfg.engine === 'neural' ? 'neural' : ''}">${cfg.voiceId}</span>
        <span class="badge">${cfg.engine}</span>
        ${isSSML ? '<span class="badge ssml">SSML</span>' : ''}
      </div>
    </div>

    <div class="card-body">
      <div class="meta-row">
        <span><strong>${charCount.toLocaleString()}</strong> chars</span>
        <span><strong>${wordCount.toLocaleString()}</strong> words</span>
        <span>Lang: <strong>${cfg.languageCode}</strong></span>
        ${base64Audio ? '<span>✅ Synthesized</span>' : '<span>📄 Script only</span>'}
      </div>

      ${audioSection}
      ${scriptSection}
    </div>
  </div>

  <div class="toast" id="toast"></div>

  <script>
    function adjustRate(delta) {
      const audio = document.getElementById('player');
      if (!audio) return;
      audio.playbackRate = Math.min(2.0, Math.max(0.25, audio.playbackRate + delta));
      document.getElementById('rate-display').textContent = audio.playbackRate.toFixed(2) + '×';
    }

    function copyScript() {
      const text = document.getElementById('script')?.innerText || '';
      navigator.clipboard.writeText(text).then(() => showToast('Copied!'));
    }

    function showToast(msg) {
      const t = document.getElementById('toast');
      t.textContent = msg;
      t.classList.add('show');
      setTimeout(() => t.classList.remove('show'), 1800);
    }
  </script>
</body>
</html>`;
}

// ─── Multi-Language Webview HTML ─────────────────────────────────────────────

const LANG_LABELS: Record<string, string> = {
  'en-US': 'English (US)',
  'es-US': 'Spanish (US)',
  'en-GB': 'English (UK)',
  'de-DE': 'German',
  'fr-FR': 'French',
  'ja-JP': 'Japanese',
};

const LANG_FLAGS: Record<string, string> = {
  'en-US': '🇺🇸',
  'es-US': '🇲🇽',
  'en-GB': '🇬🇧',
  'de-DE': '🇩🇪',
  'fr-FR': '🇫🇷',
  'ja-JP': '🇯🇵',
};

function buildMultiLangWebviewHtml(blocks: SynthesizedLangBlock[], cfg: IvrConfig): string {
  const langSections = blocks.map((block, i) => {
    const isSSML = cfg.ssmlAutoDetect && block.content.trim().startsWith('<speak>');
    const transcript = isSSML ? ssmlToTranscript(block.content) : block.content;
    const safeText = escapeHtml(transcript);
    const charCount = block.content.length;
    const wordCount = transcript.split(/\s+/).filter(Boolean).length;
    const flag = LANG_FLAGS[block.langCode] || '🌐';
    const label = LANG_LABELS[block.langCode] || block.langCode;
    const playerId = `player-${i}`;
    const rateId = `rate-${i}`;

    return `
    <div class="lang-block" data-lang="${escapeHtml(block.langCode)}">
      <div class="lang-header">
        <h3>${flag} ${escapeHtml(label)}</h3>
        <div class="badge-row">
          <span class="badge lang-badge">${escapeHtml(block.langCode)}</span>
          <span class="badge ${cfg.engine === 'neural' ? 'neural' : ''}">${escapeHtml(block.voiceId)}</span>
          ${isSSML ? '<span class="badge ssml">SSML</span>' : ''}
        </div>
      </div>

      <div class="meta-row">
        <span><strong>${charCount.toLocaleString()}</strong> chars</span>
        <span><strong>${wordCount.toLocaleString()}</strong> words</span>
      </div>

      <div class="section-label">Playback</div>
      <div class="audio-wrap">
        <audio id="${playerId}" controls>
          <source src="data:audio/mpeg;base64,${block.base64Audio}" type="audio/mpeg" />
        </audio>
      </div>
      <div class="controls">
        <button data-action="restart" data-player="${playerId}">⏮ Restart</button>
        <button data-action="slower" data-player="${playerId}">🐢 Slower</button>
        <button data-action="faster" data-player="${playerId}">🐇 Faster</button>
        <span id="${rateId}" class="rate-badge">1.0×</span>
      </div>

      ${cfg.showRenderedScript ? `
      <div class="section-label">
        Rendered Script
        <span class="copy-btn" data-action="copy" data-target="script-${i}">📋 Copy</span>
      </div>
      <div class="transcript ${isSSML ? 'ssml' : ''}" id="script-${i}">${safeText}</div>` : ''}
    </div>`;
  }).join('\n');

  // "Play All" button logic: plays each audio in sequence
  const playerIds = blocks.map((_, i) => `player-${i}`);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>IVR Preview — All Languages</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: var(--vscode-font-family, -apple-system, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      padding: 20px;
      line-height: 1.5;
    }

    .header-card {
      max-width: 720px;
      margin: 0 auto 16px;
      border: 1px solid var(--vscode-panel-border, #444);
      border-radius: 10px;
      overflow: hidden;
    }

    .header-card .card-header {
      background: var(--vscode-titleBar-activeBackground, #2d2d2d);
      padding: 14px 18px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .header-card .card-header h2 {
      font-size: 14px;
      font-weight: 600;
      color: var(--vscode-titleBar-activeForeground, #fff);
    }

    .play-all-bar {
      padding: 12px 18px;
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .btn-play-all {
      font-size: 13px;
      font-weight: 600;
      padding: 6px 16px;
      border: none;
      border-radius: 6px;
      background: var(--vscode-button-background, #0e639c);
      color: var(--vscode-button-foreground, #fff);
      cursor: pointer;
    }
    .btn-play-all:hover { background: var(--vscode-button-hoverBackground, #1177bb); }

    .lang-block {
      max-width: 720px;
      margin: 0 auto 20px;
      border: 1px solid var(--vscode-panel-border, #444);
      border-radius: 10px;
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .lang-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .lang-header h3 {
      font-size: 15px;
      font-weight: 600;
    }

    .badge-row { display: flex; gap: 6px; flex-wrap: wrap; }

    .badge {
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 4px;
      background: var(--vscode-badge-background, #444);
      color: var(--vscode-badge-foreground, #ccc);
    }
    .badge.ssml { background: #4a3f1a; color: #f0c060; }
    .badge.neural { background: #1a3a4a; color: #60c0f0; }
    .badge.lang-badge { background: #3a1a4a; color: #c080f0; }

    .section-label {
      font-size: 10px; font-weight: 700; text-transform: uppercase;
      letter-spacing: 1.2px;
      color: var(--vscode-descriptionForeground, #888);
      display: flex; align-items: center; justify-content: space-between;
    }

    .audio-wrap audio { width: 100%; accent-color: var(--vscode-textLink-foreground, #4ec9b0); }

    .controls {
      display: flex; align-items: center; gap: 8px; margin-top: 4px;
    }
    .controls button {
      font-size: 12px; padding: 4px 10px;
      border: 1px solid var(--vscode-button-border, #555); border-radius: 4px;
      background: var(--vscode-button-secondaryBackground, #3a3a3a);
      color: var(--vscode-button-secondaryForeground, #ccc); cursor: pointer;
    }
    .controls button:hover { background: var(--vscode-button-secondaryHoverBackground, #4a4a4a); }

    .rate-badge { font-size: 12px; font-weight: 600; color: var(--vscode-textLink-foreground, #4ec9b0); }

    .meta-row {
      display: flex; gap: 16px; font-size: 12px;
      color: var(--vscode-descriptionForeground, #888);
    }
    .meta-row span strong { color: var(--vscode-foreground); }

    .transcript {
      background: var(--vscode-input-background, #1e1e1e);
      border: 1px solid var(--vscode-input-border, #3c3c3c);
      border-radius: 6px; padding: 14px;
      font-size: 13px; line-height: 1.7;
      white-space: pre-wrap; word-break: break-word;
      max-height: 300px; overflow-y: auto;
      font-family: var(--vscode-editor-font-family, 'Courier New', monospace);
    }
    .transcript.ssml { border-left: 3px solid #f0c060; }

    .copy-btn {
      cursor: pointer; font-size: 11px;
      color: var(--vscode-textLink-foreground, #4ec9b0);
      text-transform: none; letter-spacing: 0; font-weight: normal;
    }
    .copy-btn:hover { text-decoration: underline; }

    .toast {
      position: fixed; bottom: 20px; right: 20px;
      background: var(--vscode-notificationCenterHeader-background, #2d2d2d);
      color: var(--vscode-foreground);
      border: 1px solid var(--vscode-panel-border, #444);
      padding: 8px 14px; border-radius: 6px; font-size: 12px;
      opacity: 0; transition: opacity 0.3s; pointer-events: none;
    }
    .toast.show { opacity: 1; }
  </style>
</head>
<body>

  <div class="header-card">
    <div class="card-header">
      <h2>🌐 IVR Preview — All Languages</h2>
      <div class="badge-row">
        <span class="badge">${blocks.length} language${blocks.length !== 1 ? 's' : ''}</span>
        <span class="badge">${escapeHtml(cfg.engine)}</span>
      </div>
    </div>
    <div class="play-all-bar">
      <button class="btn-play-all" id="play-all-btn">▶ Play All Languages</button>
      <span id="play-all-status" style="font-size:12px;color:var(--vscode-descriptionForeground,#888)"></span>
    </div>
  </div>

  ${langSections}

  <div class="toast" id="toast"></div>

  <script>
    const playerIds = ${JSON.stringify(playerIds)};

    // Play All — sequential playback
    document.getElementById('play-all-btn').addEventListener('click', function() {
      let idx = 0;
      const status = document.getElementById('play-all-status');

      function playNext() {
        if (idx >= playerIds.length) {
          status.textContent = 'Done';
          return;
        }
        const audio = document.getElementById(playerIds[idx]);
        const langBlock = audio.closest('.lang-block');
        const langCode = langBlock ? langBlock.dataset.lang : '';
        status.textContent = 'Playing ' + langCode + ' (' + (idx + 1) + '/' + playerIds.length + ')';
        audio.currentTime = 0;
        audio.play();
        audio.onended = function() {
          idx++;
          playNext();
        };
      }
      playNext();
    });

    // Delegated event handlers
    document.addEventListener('click', function(e) {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const playerId = btn.dataset.player;
      const target = btn.dataset.target;

      if (action === 'restart' && playerId) {
        const a = document.getElementById(playerId);
        if (a) { a.currentTime = 0; a.play(); }
      } else if (action === 'slower' && playerId) {
        adjustRate(playerId, -0.25);
      } else if (action === 'faster' && playerId) {
        adjustRate(playerId, 0.25);
      } else if (action === 'copy' && target) {
        const el = document.getElementById(target);
        if (el) {
          navigator.clipboard.writeText(el.innerText).then(function() { showToast('Copied!'); });
        }
      }
    });

    function adjustRate(playerId, delta) {
      const audio = document.getElementById(playerId);
      if (!audio) return;
      audio.playbackRate = Math.min(2.0, Math.max(0.25, audio.playbackRate + delta));
      const rateId = playerId.replace('player-', 'rate-');
      const rateEl = document.getElementById(rateId);
      if (rateEl) rateEl.textContent = audio.playbackRate.toFixed(2) + '\\u00d7';
    }

    function showToast(msg) {
      const t = document.getElementById('toast');
      t.textContent = msg;
      t.classList.add('show');
      setTimeout(function() { t.classList.remove('show'); }, 1800);
    }
  </script>
</body>
</html>`;
}

// ─── Utilities ────────────────────────────────────────────────────────────────

// ─── SSML Reference Panel ────────────────────────────────────────────────────

let ssmlPanel: vscode.WebviewPanel | undefined;

function showSsmlReference(context: vscode.ExtensionContext) {
  if (ssmlPanel) {
    ssmlPanel.reveal(vscode.ViewColumn.Beside);
    return;
  }

  ssmlPanel = vscode.window.createWebviewPanel(
    'ivrSsmlReference',
    '📖 SSML Reference — Polly Neural',
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  );

  ssmlPanel.onDidDispose(() => { ssmlPanel = undefined; });
  ssmlPanel.webview.html = buildSsmlReferenceHtml();
}

function buildSsmlReferenceHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>SSML Reference</title>
<style>
  :root {
    --bg: var(--vscode-editor-background, #1e1e1e);
    --fg: var(--vscode-editor-foreground, #d4d4d4);
    --accent: var(--vscode-textLink-foreground, #3794ff);
    --card-bg: var(--vscode-editorWidget-background, #252526);
    --border: var(--vscode-widget-border, #454545);
    --tag: #569cd6;
    --attr: #9cdcfe;
    --val: #ce9178;
    --comment: #6a9955;
    --badge-bg: var(--vscode-badge-background, #4d4d4d);
    --badge-fg: var(--vscode-badge-foreground, #fff);
    --warn-bg: #4e3a1a;
    --warn-border: #a68a3e;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: var(--vscode-font-family, system-ui); background: var(--bg); color: var(--fg); padding: 24px; line-height: 1.6; }

  h1 { font-size: 1.6em; margin-bottom: 4px; color: var(--accent); }
  h1 span { font-size: 0.5em; color: var(--fg); opacity: 0.6; display: block; font-weight: normal; }
  h2 { font-size: 1.2em; margin: 28px 0 12px; padding-bottom: 6px; border-bottom: 1px solid var(--border); color: var(--accent); }
  h3 { font-size: 1em; margin: 16px 0 8px; }

  .section { background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; padding: 16px 20px; margin: 12px 0; }
  .section h3 { margin-top: 0; }

  .tag-name { color: var(--tag); font-family: monospace; font-size: 1.05em; font-weight: bold; }
  .description { margin: 6px 0 10px; opacity: 0.85; }

  table { width: 100%; border-collapse: collapse; margin: 8px 0 12px; font-size: 0.9em; }
  th, td { text-align: left; padding: 6px 10px; border: 1px solid var(--border); }
  th { background: rgba(255,255,255,0.05); font-weight: 600; }
  td code { color: var(--val); }

  pre { background: rgba(0,0,0,0.25); border: 1px solid var(--border); border-radius: 6px; padding: 12px 14px; margin: 8px 0; overflow-x: auto; font-size: 0.85em; line-height: 1.5; position: relative; }
  pre .copy-btn { position: absolute; top: 6px; right: 6px; background: var(--badge-bg); color: var(--badge-fg); border: none; border-radius: 4px; padding: 2px 8px; font-size: 0.8em; cursor: pointer; opacity: 0; transition: opacity 0.2s; }
  pre:hover .copy-btn { opacity: 1; }
  .xml-tag { color: var(--tag); }
  .xml-attr { color: var(--attr); }
  .xml-val { color: var(--val); }
  .xml-comment { color: var(--comment); font-style: italic; }
  .xml-text { color: var(--fg); }

  .badge { display: inline-block; background: var(--badge-bg); color: var(--badge-fg); padding: 2px 8px; border-radius: 10px; font-size: 0.8em; margin: 2px 2px; }
  .badge.warn { background: var(--warn-bg); border: 1px solid var(--warn-border); color: #e8c86a; }

  .warn-box { background: var(--warn-bg); border: 1px solid var(--warn-border); border-radius: 8px; padding: 14px 18px; margin: 16px 0; }
  .warn-box h3 { color: #e8c86a; margin: 0 0 8px; }
  .warn-box ul { padding-left: 20px; }
  .warn-box li { margin: 4px 0; opacity: 0.9; }

  .tips { background: rgba(55,148,255,0.08); border: 1px solid var(--accent); border-radius: 8px; padding: 14px 18px; margin: 20px 0; }
  .tips h3 { color: var(--accent); margin: 0 0 8px; }
  .tips ol { padding-left: 20px; }
  .tips li { margin: 6px 0; }

  .toc { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0 20px; }
  .toc a { color: var(--badge-fg); background: var(--badge-bg); padding: 4px 12px; border-radius: 14px; text-decoration: none; font-size: 0.85em; transition: background 0.2s; }
  .toc a:hover { background: var(--accent); color: #fff; }

  #toast { position: fixed; bottom: 20px; right: 20px; background: var(--accent); color: #fff; padding: 8px 18px; border-radius: 6px; opacity: 0; transition: opacity 0.3s; pointer-events: none; }
  #toast.show { opacity: 1; }

  .try-it { margin-top: 8px; }
  .try-it button { background: var(--accent); color: #fff; border: none; border-radius: 4px; padding: 4px 12px; cursor: pointer; font-size: 0.85em; }
  .try-it button:hover { opacity: 0.85; }
</style>
</head>
<body>
  <h1>📖 SSML Reference <span>Amazon Polly — Tag Availability by Engine</span></h1>

  <div class="toc">
    <a href="#availability">Availability Matrix</a>
    <a href="#speak">&lt;speak&gt;</a>
    <a href="#break">&lt;break&gt;</a>
    <a href="#p">&lt;p&gt;</a>
    <a href="#s">&lt;s&gt;</a>
    <a href="#say-as">&lt;say-as&gt;</a>
    <a href="#phoneme">&lt;phoneme&gt;</a>
    <a href="#sub">&lt;sub&gt;</a>
    <a href="#w">&lt;w&gt;</a>
    <a href="#prosody">&lt;prosody&gt;</a>
    <a href="#lang">&lt;lang&gt;</a>
    <a href="#mark">&lt;mark&gt;</a>
    <a href="#unsupported">Not Supported</a>
    <a href="#tips">IVR Tips</a>
  </div>

  <!-- ═══════════════ AVAILABILITY MATRIX ═══════════════ -->
  <h2 id="availability">Tag Availability by Engine</h2>
  <div class="section">
    <table>
      <tr><th>Tag</th><th>Purpose</th><th>Neural</th><th>Long-form</th><th>Generative</th></tr>
      <tr><td><code>&lt;break&gt;</code></td><td>Add a pause</td><td>✅</td><td>✅</td><td>✅</td></tr>
      <tr><td><code>&lt;lang&gt;</code></td><td>Switch language</td><td>✅</td><td>✅</td><td>✅</td></tr>
      <tr><td><code>&lt;mark&gt;</code></td><td>Position bookmark</td><td>✅</td><td>✅</td><td>⚠️ Partial</td></tr>
      <tr><td><code>&lt;p&gt;</code> / <code>&lt;s&gt;</code></td><td>Paragraph / sentence</td><td>✅</td><td>✅</td><td>✅</td></tr>
      <tr><td><code>&lt;phoneme&gt;</code></td><td>IPA pronunciation</td><td>✅</td><td>✅</td><td>⚠️ Partial</td></tr>
      <tr><td><code>&lt;prosody&gt;</code></td><td>Rate, pitch, volume</td><td>⚠️ <strong>Rate only</strong></td><td>⚠️ Partial</td><td>⚠️ Partial</td></tr>
      <tr><td><code>&lt;say-as&gt;</code></td><td>Pronunciation control</td><td>⚠️ Partial</td><td>✅</td><td>✅</td></tr>
      <tr><td><code>&lt;speak&gt;</code></td><td>Root element</td><td>✅</td><td>✅</td><td>✅</td></tr>
      <tr><td><code>&lt;sub&gt;</code></td><td>Substitution</td><td>✅</td><td>✅</td><td>✅</td></tr>
      <tr><td><code>&lt;w&gt;</code></td><td>Word role</td><td>✅</td><td>✅</td><td>✅</td></tr>
      <tr style="opacity:0.5"><td><code>&lt;emphasis&gt;</code></td><td>Emphasize words</td><td>❌</td><td>❌</td><td>❌</td></tr>
      <tr style="opacity:0.5"><td><code>&lt;prosody amazon:max-duration&gt;</code></td><td>Max speech duration</td><td>❌</td><td>❌</td><td>❌</td></tr>
      <tr style="opacity:0.5"><td><code>&lt;amazon:auto-breaths&gt;</code></td><td>Breathing sounds</td><td>❌</td><td>❌</td><td>❌</td></tr>
      <tr style="opacity:0.5"><td><code>&lt;amazon:effect whispered&gt;</code></td><td>Whispered speech</td><td>❌</td><td>❌</td><td>❌</td></tr>
      <tr style="opacity:0.5"><td><code>&lt;amazon:effect drc&gt;</code></td><td>Dynamic range compression</td><td>❌</td><td>✅</td><td>❌</td></tr>
      <tr style="opacity:0.5"><td><code>&lt;amazon:effect phonation="soft"&gt;</code></td><td>Soft speaking</td><td>❌</td><td>❌</td><td>❌</td></tr>
      <tr style="opacity:0.5"><td><code>&lt;amazon:effect vocal-tract-length&gt;</code></td><td>Timbre control</td><td>❌</td><td>❌</td><td>❌</td></tr>
      <tr style="opacity:0.5"><td><code>&lt;amazon:domain name="news"&gt;</code></td><td>Newscaster style</td><td>⚠️ Select voices</td><td>❌</td><td>❌</td></tr>
    </table>
    <p class="description" style="margin-top:10px">✅ = Full support &nbsp;&nbsp; ⚠️ = Partial / limited &nbsp;&nbsp; ❌ = Not available (will cause an error)</p>
  </div>

  <!-- ═══════════════ SPEAK ═══════════════ -->
  <h2 id="speak">Root Tag</h2>
  <div class="section">
    <h3><span class="tag-name">&lt;speak&gt;</span></h3>
    <p class="description"><strong>Required.</strong> Every SSML document must be wrapped in <code>&lt;speak&gt;</code> tags.</p>
    <pre><code><span class="xml-tag">&lt;speak&gt;</span>
  <span class="xml-text">Hello, welcome to our service.</span>
<span class="xml-tag">&lt;/speak&gt;</span></code><button class="copy-btn" onclick="copyCode(this)">Copy</button></pre>
  </div>

  <!-- ═══════════════ BREAK ═══════════════ -->
  <h2 id="break">Pauses &amp; Structure</h2>
  <div class="section">
    <h3><span class="tag-name">&lt;break&gt;</span> <span class="badge">Pause</span> <span class="badge">Neural ✅</span> <span class="badge">Long-form ✅</span> <span class="badge">Generative ✅</span></h3>
    <p class="description">Insert a pause in speech. Use <code>time</code> or <code>strength</code>.</p>
    <table>
      <tr><th>Attribute</th><th>Values</th></tr>
      <tr><td><code>time</code></td><td><code>100ms</code>, <code>500ms</code>, <code>1s</code>, <code>2s</code> (max 10s)</td></tr>
      <tr><td><code>strength</code></td><td><code>none</code>, <code>x-weak</code>, <code>weak</code>, <code>medium</code>, <code>strong</code>, <code>x-strong</code></td></tr>
    </table>
    <pre><code><span class="xml-text">Please hold.</span> <span class="xml-tag">&lt;break</span> <span class="xml-attr">time</span>=<span class="xml-val">"500ms"</span><span class="xml-tag">/&gt;</span> <span class="xml-text">We are connecting you now.</span>
<span class="xml-text">Your balance is due.</span> <span class="xml-tag">&lt;break</span> <span class="xml-attr">strength</span>=<span class="xml-val">"strong"</span><span class="xml-tag">/&gt;</span> <span class="xml-text">Please pay promptly.</span></code><button class="copy-btn" onclick="copyCode(this)">Copy</button></pre>
  </div>

  <!-- ═══════════════ P ═══════════════ -->
  <div class="section" id="p">
    <h3><span class="tag-name">&lt;p&gt;</span> <span class="badge">Paragraph</span> <span class="badge">Neural ✅</span> <span class="badge">Long-form ✅</span> <span class="badge">Generative ✅</span></h3>
    <p class="description">Groups text into a paragraph with a natural pause before and after.</p>
    <pre><code><span class="xml-tag">&lt;p&gt;</span><span class="xml-text">Welcome to our automated payment system.</span><span class="xml-tag">&lt;/p&gt;</span>
<span class="xml-tag">&lt;p&gt;</span><span class="xml-text">Please have your account number ready.</span><span class="xml-tag">&lt;/p&gt;</span></code><button class="copy-btn" onclick="copyCode(this)">Copy</button></pre>
  </div>

  <!-- ═══════════════ S ═══════════════ -->
  <div class="section" id="s">
    <h3><span class="tag-name">&lt;s&gt;</span> <span class="badge">Sentence</span> <span class="badge">Neural ✅</span> <span class="badge">Long-form ✅</span> <span class="badge">Generative ✅</span></h3>
    <p class="description">Adds a natural sentence-level pause.</p>
    <pre><code><span class="xml-tag">&lt;s&gt;</span><span class="xml-text">Your appointment is confirmed.</span><span class="xml-tag">&lt;/s&gt;</span>
<span class="xml-tag">&lt;s&gt;</span><span class="xml-text">We look forward to seeing you.</span><span class="xml-tag">&lt;/s&gt;</span></code><button class="copy-btn" onclick="copyCode(this)">Copy</button></pre>
  </div>

  <!-- ═══════════════ SAY-AS ═══════════════ -->
  <h2 id="say-as">Pronunciation &amp; Interpretation</h2>
  <div class="section">
    <h3><span class="tag-name">&lt;say-as&gt;</span> <span class="badge">Most Versatile</span> <span class="badge warn">Neural ⚠️ Partial</span> <span class="badge">Long-form ✅</span> <span class="badge">Generative ✅</span></h3>
    <p class="description">Controls how text is spoken. The most important tag for IVR scripting.</p>
    <table>
      <tr><th><code>interpret-as</code></th><th>Input</th><th>Spoken As</th></tr>
      <tr><td><code>characters</code> / <code>spell-out</code></td><td>ABC</td><td>"A B C"</td></tr>
      <tr><td><code>cardinal</code> / <code>number</code></td><td>1234</td><td>"one thousand two hundred thirty-four"</td></tr>
      <tr><td><code>ordinal</code></td><td>1</td><td>"first"</td></tr>
      <tr><td><code>digits</code></td><td>1234</td><td>"one two three four"</td></tr>
      <tr><td><code>fraction</code></td><td>3/5</td><td>"three fifths"</td></tr>
      <tr><td><code>unit</code></td><td>100mph</td><td>"one hundred miles per hour"</td></tr>
      <tr><td><code>date</code></td><td>03/15/2025</td><td>"March fifteenth, twenty twenty-five"</td></tr>
      <tr><td><code>time</code></td><td>1:30pm</td><td>"one thirty PM"</td></tr>
      <tr><td><code>telephone</code></td><td>1-800-555-0199</td><td>spoken phone number</td></tr>
      <tr><td><code>address</code></td><td>123 Main St</td><td>spoken street address</td></tr>
      <tr><td><code>currency</code></td><td>$42.50</td><td>"forty-two dollars and fifty cents"</td></tr>
    </table>
    <pre><code><span class="xml-comment">&lt;!-- Account number digit by digit --&gt;</span>
<span class="xml-text">Your account: </span><span class="xml-tag">&lt;say-as</span> <span class="xml-attr">interpret-as</span>=<span class="xml-val">"digits"</span><span class="xml-tag">&gt;</span><span class="xml-text">4521</span><span class="xml-tag">&lt;/say-as&gt;</span>

<span class="xml-comment">&lt;!-- Currency --&gt;</span>
<span class="xml-text">Balance: </span><span class="xml-tag">&lt;say-as</span> <span class="xml-attr">interpret-as</span>=<span class="xml-val">"currency"</span> <span class="xml-attr">language</span>=<span class="xml-val">"en-US"</span><span class="xml-tag">&gt;</span><span class="xml-text">$247.50</span><span class="xml-tag">&lt;/say-as&gt;</span>

<span class="xml-comment">&lt;!-- Phone number --&gt;</span>
<span class="xml-text">Call us: </span><span class="xml-tag">&lt;say-as</span> <span class="xml-attr">interpret-as</span>=<span class="xml-val">"telephone"</span><span class="xml-tag">&gt;</span><span class="xml-text">1-800-555-0199</span><span class="xml-tag">&lt;/say-as&gt;</span>

<span class="xml-comment">&lt;!-- Date --&gt;</span>
<span class="xml-text">Due on: </span><span class="xml-tag">&lt;say-as</span> <span class="xml-attr">interpret-as</span>=<span class="xml-val">"date"</span> <span class="xml-attr">format</span>=<span class="xml-val">"mdy"</span><span class="xml-tag">&gt;</span><span class="xml-text">03/15/2025</span><span class="xml-tag">&lt;/say-as&gt;</span>

<span class="xml-comment">&lt;!-- Ordinal --&gt;</span>
<span class="xml-text">You are caller </span><span class="xml-tag">&lt;say-as</span> <span class="xml-attr">interpret-as</span>=<span class="xml-val">"ordinal"</span><span class="xml-tag">&gt;</span><span class="xml-text">3</span><span class="xml-tag">&lt;/say-as&gt;</span><span class="xml-text"> in the queue.</span></code><button class="copy-btn" onclick="copyCode(this)">Copy</button></pre>
    <p class="description" style="margin-top:10px"><strong>Date format options:</strong> <code>mdy</code>, <code>dmy</code>, <code>ymd</code>, <code>md</code>, <code>dm</code>, <code>ym</code>, <code>my</code>, <code>d</code>, <code>m</code>, <code>y</code></p>
  </div>

  <!-- ═══════════════ PHONEME ═══════════════ -->
  <div class="section" id="phoneme">
    <h3><span class="tag-name">&lt;phoneme&gt;</span> <span class="badge">Custom Pronunciation</span> <span class="badge">Neural ✅</span> <span class="badge">Long-form ✅</span> <span class="badge warn">Generative ⚠️</span></h3>
    <p class="description">Override pronunciation using IPA or X-SAMPA phonetic alphabet.</p>
    <table>
      <tr><th>Attribute</th><th>Values</th></tr>
      <tr><td><code>alphabet</code></td><td><code>ipa</code>, <code>x-sampa</code></td></tr>
      <tr><td><code>ph</code></td><td>Phonetic transcription</td></tr>
    </table>
    <pre><code><span class="xml-text">Thank you for choosing </span><span class="xml-tag">&lt;phoneme</span> <span class="xml-attr">alphabet</span>=<span class="xml-val">"ipa"</span> <span class="xml-attr">ph</span>=<span class="xml-val">"pɪˈkɑːn"</span><span class="xml-tag">&gt;</span><span class="xml-text">pecan</span><span class="xml-tag">&lt;/phoneme&gt;</span><span class="xml-text"> insurance.</span></code><button class="copy-btn" onclick="copyCode(this)">Copy</button></pre>
  </div>

  <!-- ═══════════════ SUB ═══════════════ -->
  <div class="section" id="sub">
    <h3><span class="tag-name">&lt;sub&gt;</span> <span class="badge">Substitution</span> <span class="badge">Neural ✅</span> <span class="badge">Long-form ✅</span> <span class="badge">Generative ✅</span></h3>
    <p class="description">Substitute spoken text for an abbreviation or symbol.</p>
    <pre><code><span class="xml-text">Please visit </span><span class="xml-tag">&lt;sub</span> <span class="xml-attr">alias</span>=<span class="xml-val">"World Wide Web Consortium"</span><span class="xml-tag">&gt;</span><span class="xml-text">W3C</span><span class="xml-tag">&lt;/sub&gt;</span><span class="xml-text"> for details.</span>
<span class="xml-text">Account type: </span><span class="xml-tag">&lt;sub</span> <span class="xml-attr">alias</span>=<span class="xml-val">"premium plus"</span><span class="xml-tag">&gt;</span><span class="xml-text">PP</span><span class="xml-tag">&lt;/sub&gt;</span><span class="xml-text">.</span></code><button class="copy-btn" onclick="copyCode(this)">Copy</button></pre>
  </div>

  <!-- ═══════════════ W ═══════════════ -->
  <div class="section" id="w">
    <h3><span class="tag-name">&lt;w&gt;</span> <span class="badge">Word Role</span> <span class="badge">Neural ✅</span> <span class="badge">Long-form ✅</span> <span class="badge">Generative ✅</span></h3>
    <p class="description">Specify word role to disambiguate pronunciation of homographs.</p>
    <table>
      <tr><th><code>role</code></th><th>Meaning</th><th>Example</th></tr>
      <tr><td><code>amazon:VB</code></td><td>Verb</td><td>I will <strong>read</strong> it</td></tr>
      <tr><td><code>amazon:VBD</code></td><td>Past tense</td><td>I <strong>read</strong> it yesterday</td></tr>
      <tr><td><code>amazon:NN</code></td><td>Noun</td><td>the <strong>record</strong></td></tr>
      <tr><td><code>amazon:DT</code></td><td>Default</td><td>—</td></tr>
    </table>
    <pre><code><span class="xml-text">Please </span><span class="xml-tag">&lt;w</span> <span class="xml-attr">role</span>=<span class="xml-val">"amazon:VB"</span><span class="xml-tag">&gt;</span><span class="xml-text">read</span><span class="xml-tag">&lt;/w&gt;</span><span class="xml-text"> the following terms.</span>
<span class="xml-text">We have updated your </span><span class="xml-tag">&lt;w</span> <span class="xml-attr">role</span>=<span class="xml-val">"amazon:NN"</span><span class="xml-tag">&gt;</span><span class="xml-text">record</span><span class="xml-tag">&lt;/w&gt;</span><span class="xml-text">.</span></code><button class="copy-btn" onclick="copyCode(this)">Copy</button></pre>
  </div>

  <!-- ═══════════════ PROSODY ═══════════════ -->
  <h2 id="prosody">Prosody (Rate)</h2>
  <div class="section">
    <h3><span class="tag-name">&lt;prosody&gt;</span> <span class="badge warn">Neural ⚠️ Rate only</span> <span class="badge warn">Long-form ⚠️ Partial</span> <span class="badge warn">Generative ⚠️ Partial</span></h3>
    <p class="description">Control speech rate, pitch, and volume. <strong>Neural engine only supports <code>rate</code></strong> — <code>pitch</code> and <code>volume</code> will cause an error. Long-form and generative have partial support.</p>
    <table>
      <tr><th>Attribute</th><th>Values</th></tr>
      <tr><td><code>rate</code></td><td><code>x-slow</code>, <code>slow</code>, <code>medium</code>, <code>fast</code>, <code>x-fast</code>, or percentage (<code>75%</code>, <code>150%</code>)</td></tr>
    </table>
    <pre><code><span class="xml-tag">&lt;prosody</span> <span class="xml-attr">rate</span>=<span class="xml-val">"slow"</span><span class="xml-tag">&gt;</span>
  <span class="xml-text">This is an important message regarding your account.</span>
<span class="xml-tag">&lt;/prosody&gt;</span>

<span class="xml-tag">&lt;prosody</span> <span class="xml-attr">rate</span>=<span class="xml-val">"110%"</span><span class="xml-tag">&gt;</span>
  <span class="xml-text">Terms and conditions apply. See website for details.</span>
<span class="xml-tag">&lt;/prosody&gt;</span></code><button class="copy-btn" onclick="copyCode(this)">Copy</button></pre>
  </div>

  <!-- ═══════════════ LANG ═══════════════ -->
  <h2 id="lang">Language</h2>
  <div class="section">
    <h3><span class="tag-name">&lt;lang&gt;</span> <span class="badge">Multilingual</span> <span class="badge">Neural ✅</span> <span class="badge">Long-form ✅</span> <span class="badge">Generative ✅</span></h3>
    <p class="description">Switch language mid-speech for multilingual IVR flows.</p>
    <pre><code><span class="xml-text">Thank you for calling.</span>
<span class="xml-tag">&lt;lang</span> <span class="xml-attr">xml:lang</span>=<span class="xml-val">"es-US"</span><span class="xml-tag">&gt;</span><span class="xml-text">Para español, oprima el dos.</span><span class="xml-tag">&lt;/lang&gt;</span>
<span class="xml-tag">&lt;lang</span> <span class="xml-attr">xml:lang</span>=<span class="xml-val">"fr-FR"</span><span class="xml-tag">&gt;</span><span class="xml-text">Pour le français, appuyez sur le trois.</span><span class="xml-tag">&lt;/lang&gt;</span></code><button class="copy-btn" onclick="copyCode(this)">Copy</button></pre>
  </div>

  <!-- ═══════════════ MARK ═══════════════ -->
  <h2 id="mark">Markers</h2>
  <div class="section">
    <h3><span class="tag-name">&lt;mark&gt;</span> <span class="badge">Bookmark</span> <span class="badge">Neural ✅</span> <span class="badge">Long-form ✅</span> <span class="badge warn">Generative ⚠️</span></h3>
    <p class="description">Insert a named bookmark — useful for tracking position in the audio stream via Polly's speech marks output.</p>
    <pre><code><span class="xml-tag">&lt;mark</span> <span class="xml-attr">name</span>=<span class="xml-val">"greeting"</span><span class="xml-tag">/&gt;</span>
<span class="xml-text">Hello, welcome to our service.</span>
<span class="xml-tag">&lt;mark</span> <span class="xml-attr">name</span>=<span class="xml-val">"account_info"</span><span class="xml-tag">/&gt;</span>
<span class="xml-text">Your account balance is due.</span></code><button class="copy-btn" onclick="copyCode(this)">Copy</button></pre>
  </div>

  <!-- ═══════════════ NOT SUPPORTED ═══════════════ -->
  <div class="warn-box" id="unsupported">
    <h3>⚠️ What You CAN'T Do</h3>
    <p>These tags will <strong>cause an error</strong> if used with unsupported engines. Polly does not silently ignore them.</p>
    <ul>
      <li><code>&lt;prosody pitch="..."&gt;</code> — <strong>No pitch control on neural.</strong> Only <code>rate</code> is supported.</li>
      <li><code>&lt;prosody volume="..."&gt;</code> — <strong>No volume control on neural.</strong> Only <code>rate</code> is supported.</li>
      <li><code>&lt;emphasis&gt;</code> — <strong>Not available on any engine</strong> (neural, long-form, or generative).</li>
      <li><code>&lt;amazon:effect name="whispered"&gt;</code> — <strong>Not available</strong> on neural or generative.</li>
      <li><code>&lt;amazon:effect phonation="soft"&gt;</code> — <strong>Not available</strong> on any current engine.</li>
      <li><code>&lt;amazon:effect vocal-tract-length&gt;</code> — <strong>Not available</strong> on any current engine.</li>
      <li><code>&lt;amazon:effect name="drc"&gt;</code> — Dynamic range compression. Works on <strong>standard and long-form only</strong>, not neural or generative.</li>
      <li><code>&lt;amazon:auto-breaths&gt;</code> — Breathing sounds. <strong>Not available</strong> on any current engine.</li>
      <li><code>&lt;amazon:domain name="news"&gt;</code> — Newscaster style. <strong>Select neural voices only</strong> (e.g., Matthew, Joanna). Not available on long-form or generative.</li>
      <li><code>&lt;prosody amazon:max-duration&gt;</code> — Max speech duration constraint. <strong>Not available</strong> on any engine.</li>
    </ul>
    <p style="margin-top:12px; opacity:0.85">The extension's engine fallback logic will attempt to retry with a simpler engine or strip problematic tags automatically when errors occur.</p>
  </div>

  <!-- ═══════════════ TIPS ═══════════════ -->
  <div class="tips" id="tips">
    <h3>💡 IVR Scripting Tips</h3>
    <ol>
      <li><strong>Use <code>&lt;break&gt;</code> after questions</strong> — give the caller time to process before pressing a key</li>
      <li><strong>Spell account numbers</strong> — use <code>&lt;say-as interpret-as="digits"&gt;</code> so "4521" becomes "four five two one"</li>
      <li><strong>Speak currency properly</strong> — use <code>&lt;say-as interpret-as="currency"&gt;</code> for natural dollar amounts</li>
      <li><strong>Slow down important info</strong> — wrap key details in <code>&lt;prosody rate="slow"&gt;</code></li>
      <li><strong>Keep pauses under 3s</strong> — longer pauses can make callers think the line dropped</li>
      <li><strong>Test with different voices</strong> — pronunciation varies between neural voices</li>
    </ol>
  </div>

  <div id="toast"></div>

  <script>
    function copyCode(btn) {
      const pre = btn.closest('pre');
      const code = pre.querySelector('code');
      const text = code.innerText;
      navigator.clipboard.writeText(text).then(() => {
        const toast = document.getElementById('toast');
        toast.textContent = 'Copied!';
        toast.classList.add('show');
        setTimeout(() => toast.classList.remove('show'), 1500);
      });
    }
  </script>
</body>
</html>`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/** Strip SSML tags and collapse whitespace to produce a human-readable transcript. */
function ssmlToTranscript(ssml: string): string {
  return ssml
    .replace(/<break\s[^>]*\/?\s*>/gi, '\n')        // <break> → newline
    .replace(/<\/?speak>/gi, '')                       // remove <speak>
    .replace(/<\/?s>/gi, '')                           // remove <s> sentence tags
    .replace(/<[^>]+>/g, '')                           // strip all remaining tags
    .replace(/[ \t]+/g, ' ')                           // collapse horizontal whitespace
    .replace(/\n\s*\n/g, '\n')                         // collapse blank lines
    .trim();
}

// ─── Helper Documentation Panel ──────────────────────────────────────────────

interface ParsedParam {
  name: string;
  type: string;
  description: string;
  required: boolean;
}

interface ParsedExample {
  input: string;
  output: string;
}

interface ParsedHelper {
  name: string;
  params: string[];
  description: string;
  example: string;
  isBlock: boolean;
  category: string;
  paramDetails: ParsedParam[];
  returns: string;
  returnsType: string;
  examples: ParsedExample[];
  deprecated: boolean;
  deprecatedMessage: string;
  since: string;
  see: string[];
  sourceFile?: string;
}

function parseHelperFile(filePath: string): { helpers: ParsedHelper[]; rawSource: string } {
  const raw = fs.readFileSync(filePath, 'utf8');
  const helpers: ParsedHelper[] = [];

  const jsdocFnRegex = /\/\*\*([\s\S]*?)\*\/\s*(\w+)\s*\(([^)]*)\)/g;
  let match;

  while ((match = jsdocFnRegex.exec(raw)) !== null) {
    const jsdoc = match[1];
    const name = match[2];
    const paramsRaw = match[3];

    const lines = jsdoc.split('\n').map((l: string) => l.replace(/^\s*\*\s?/, '').trim()).filter((l: string) => l);

    // Params from signature (backward compat)
    const params = paramsRaw.split(',').map((p: string) => p.trim()).filter((p: string) => p && p !== 'options');
    const isBlock = paramsRaw.includes('options');

    // Description: lines that don't start with @
    const descLines = lines.filter((l: string) => !l.startsWith('@'));
    const description = descLines.join(' ');

    // @category
    const catLine = lines.find((l: string) => l.startsWith('@category'));
    const category = catLine ? catLine.replace(/^@category\s+/, '').trim() : '';

    // @param {type} name - description
    const paramDetails: ParsedParam[] = [];
    for (const l of lines) {
      const pm = l.match(/^@param\s+\{(\w+)\}\s+(\[?\w+\]?)\s*-?\s*(.*)$/);
      if (pm) {
        const isOptional = pm[2].startsWith('[');
        paramDetails.push({
          type: pm[1],
          name: pm[2].replace(/[\[\]]/g, ''),
          description: pm[3].trim(),
          required: !isOptional,
        });
      }
    }

    // @returns {type} description
    const retLine = lines.find((l: string) => l.startsWith('@returns') || l.startsWith('@return'));
    let returns = '';
    let returnsType = '';
    if (retLine) {
      const rm = retLine.match(/^@returns?\s+\{(\w+)\}\s*(.*)$/);
      if (rm) { returnsType = rm[1]; returns = rm[2].trim(); }
      else { returns = retLine.replace(/^@returns?\s+/, '').trim(); }
    }

    // @example / @output pairs
    const examples: ParsedExample[] = [];
    let lastExample = '';
    for (const l of lines) {
      if (l.startsWith('@example')) {
        lastExample = l.replace(/^@example\s+/, '').trim();
      } else if (l.startsWith('@output') && lastExample) {
        examples.push({ input: lastExample, output: l.replace(/^@output\s+/, '').trim() });
        lastExample = '';
      }
    }
    if (lastExample) { examples.push({ input: lastExample, output: '' }); }

    // Legacy example field
    const exampleLines = lines.filter((l: string) => l.startsWith('@example')).map((l: string) => l.replace(/^@example\s+/, '').trim());
    const example = exampleLines.join('\n');

    // @deprecated [message]
    const deprecatedLine = lines.find((l: string) => l.startsWith('@deprecated'));
    const deprecated = !!deprecatedLine;
    const deprecatedMessage = deprecatedLine ? deprecatedLine.replace(/^@deprecated\s*/, '').trim() : '';

    // @since version
    const sinceLine = lines.find((l: string) => l.startsWith('@since'));
    const since = sinceLine ? sinceLine.replace(/^@since\s+/, '').trim() : '';

    // @see helperName (can appear multiple times)
    const see: string[] = [];
    for (const l of lines) {
      if (l.startsWith('@see')) {
        see.push(l.replace(/^@see\s+/, '').trim());
      }
    }

    helpers.push({ name, params, description, example, isBlock, category, paramDetails, returns, returnsType, examples, deprecated, deprecatedMessage, since, see });
  }

  // Bare functions without JSDoc
  const bareFnRegex = /^\s+(\w+)\s*\(([^)]*)\)\s*\{/gm;
  while ((match = bareFnRegex.exec(raw)) !== null) {
    const name = match[1];
    if (helpers.find(h => h.name === name)) { continue; }
    const paramsRaw = match[2];
    const params = paramsRaw.split(',').map((p: string) => p.trim()).filter((p: string) => p && p !== 'options');
    const isBlock = paramsRaw.includes('options');
    helpers.push({ name, params, description: '', example: '', isBlock, category: '', paramDetails: [], returns: '', returnsType: '', examples: [], deprecated: false, deprecatedMessage: '', since: '', see: [] });
  }

  return { helpers, rawSource: raw };
}

let helperDocsPanel: vscode.WebviewPanel | undefined;
let loadedHelperPaths: string[] = [];
const helperWatchers: vscode.FileSystemWatcher[] = [];

interface MultiFileResult {
  allHelpers: ParsedHelper[];
  fileMap: { filePath: string; fileName: string; helpers: ParsedHelper[]; rawSource: string }[];
}

function resolveHelperPaths(cfg: IvrConfig, workspaceRoot: string): string[] {
  const paths: string[] = [];

  // From settings — string or array
  const setting = cfg.helpersFile;
  if (setting) {
    const entries = Array.isArray(setting) ? setting : [setting];
    for (const entry of entries) {
      if (typeof entry === 'string' && entry.trim()) {
        const resolved = path.resolve(workspaceRoot, entry.trim());
        if (fs.existsSync(resolved) && !paths.includes(resolved)) {
          paths.push(resolved);
        }
      }
    }
  }

  // Auto-detect common filenames if nothing configured
  if (paths.length === 0) {
    const candidates = ['ivr-helpers.js', 'helpers.js', 'handlebars-helpers.js'];
    for (const c of candidates) {
      const p = path.resolve(workspaceRoot, c);
      if (fs.existsSync(p) && !paths.includes(p)) { paths.push(p); }
    }
  }

  return paths;
}

function parseMultipleFiles(filePaths: string[]): MultiFileResult {
  const fileMap: MultiFileResult['fileMap'] = [];
  const allHelpers: ParsedHelper[] = [];

  for (const fp of filePaths) {
    const { helpers, rawSource } = parseHelperFile(fp);
    // Tag each helper with its source file
    for (const h of helpers) {
      (h as ParsedHelper & { sourceFile?: string }).sourceFile = path.basename(fp);
    }
    fileMap.push({ filePath: fp, fileName: path.basename(fp), helpers, rawSource });
    allHelpers.push(...helpers);
  }

  return { allHelpers, fileMap };
}

function refreshDocsPanel() {
  if (!helperDocsPanel) { return; }
  const result = parseMultipleFiles(loadedHelperPaths);
  helperDocsPanel.webview.html = buildHelperDocsHtml(result.allHelpers, loadedHelperPaths, result.fileMap);
}

function setupWatchers(context: vscode.ExtensionContext) {
  // Dispose old watchers
  for (const w of helperWatchers) { w.dispose(); }
  helperWatchers.length = 0;

  for (const fp of loadedHelperPaths) {
    const w = vscode.workspace.createFileSystemWatcher(fp);
    w.onDidChange(refreshDocsPanel);
    w.onDidCreate(refreshDocsPanel);
    helperWatchers.push(w);
    context.subscriptions.push(w);
  }
}

async function showHelperDocs(context: vscode.ExtensionContext) {
  const cfg = getConfig();
  const workspaceRoot = getWorkspaceRoot();

  if (!workspaceRoot) {
    vscode.window.showErrorMessage('IVR Preview: No workspace folder open.');
    return;
  }

  // Resolve paths from settings + auto-detect
  loadedHelperPaths = resolveHelperPaths(cfg, workspaceRoot);

  // If nothing found, prompt to pick a file
  if (loadedHelperPaths.length === 0) {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: true,
      filters: { 'JavaScript': ['js'] },
      openLabel: 'Select Helper File(s)',
      defaultUri: vscode.Uri.file(workspaceRoot),
    });
    if (!picked || picked.length === 0) { return; }
    loadedHelperPaths = picked.map(u => u.fsPath);
  }

  const result = parseMultipleFiles(loadedHelperPaths);

  if (helperDocsPanel) {
    helperDocsPanel.webview.html = buildHelperDocsHtml(result.allHelpers, loadedHelperPaths, result.fileMap);
    helperDocsPanel.reveal(vscode.ViewColumn.Beside);
    return;
  }

  helperDocsPanel = vscode.window.createWebviewPanel(
    'ivrHelperDocs',
    '📚 Helper Documentation',
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  );

  helperDocsPanel.onDidDispose(() => { helperDocsPanel = undefined; }, null, context.subscriptions);
  helperDocsPanel.webview.html = buildHelperDocsHtml(result.allHelpers, loadedHelperPaths, result.fileMap);

  // Polly synthesis helper (reused across multiple handlers)
  async function synthesizeAndSend(ssmlContent: string, responseType: string, responseId: string, idField: string) {
    const cfg2 = getConfig();
    const pollyConfig2: ConstructorParameters<typeof PollyClient>[0] = { region: cfg2.region };
    if (cfg2.accessKeyId && cfg2.secretAccessKey) {
      pollyConfig2.credentials = { accessKeyId: cfg2.accessKeyId, secretAccessKey: cfg2.secretAccessKey };
    }
    const polly2 = new PollyClient(pollyConfig2);
    const ssmlText = '<speak>' + ssmlContent + '</speak>';
    const cmd2 = new SynthesizeSpeechCommand({
      Text: ssmlText, TextType: 'ssml' as TextType, VoiceId: cfg2.voiceId as VoiceId,
      Engine: cfg2.engine as Engine, OutputFormat: 'mp3' as OutputFormat, LanguageCode: cfg2.languageCode as LanguageCode,
    });
    try {
      const resp2 = await polly2.send(cmd2);
      if (resp2.AudioStream) {
        const chunks2: Uint8Array[] = [];
        for await (const chunk of resp2.AudioStream as AsyncIterable<Uint8Array>) { chunks2.push(chunk); }
        const msgOut: Record<string, unknown> = { type: responseType, audio: Buffer.concat(chunks2).toString('base64') };
        msgOut[idField] = responseId;
        helperDocsPanel?.webview.postMessage(msgOut);
      }
    } catch (pollyErr) {
      const msgOut: Record<string, unknown> = { type: responseType, error: (pollyErr as Error).message };
      msgOut[idField] = responseId;
      helperDocsPanel?.webview.postMessage(msgOut);
    }
  }

  // Handle messages from the webview
  helperDocsPanel.webview.onDidReceiveMessage(
    async (msg: Record<string, unknown>) => {
      const msgType = msg.type as string;
      const helperName = msg.helperName as string;

      // "Add File" button in webview
      if (msgType === 'addFile') {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: true,
          filters: { 'JavaScript': ['js'] },
          openLabel: 'Add Helper File(s)',
          defaultUri: vscode.Uri.file(workspaceRoot),
        });
        if (picked && picked.length > 0) {
          for (const u of picked) {
            if (!loadedHelperPaths.includes(u.fsPath)) {
              loadedHelperPaths.push(u.fsPath);
            }
          }
          setupWatchers(context);
          refreshDocsPanel();
        }
        return;
      }

      // "Remove File" button
      if (msgType === 'removeFile') {
        const fpToRemove = msg.filePath as string;
        loadedHelperPaths = loadedHelperPaths.filter(p => p !== fpToRemove);
        setupWatchers(context);
        refreshDocsPanel();
        return;
      }

      // Try inline helper / Try & Speak
      if (msgType === 'tryHelper' || msgType === 'tryAndSpeak') {
        const args = msg.args as string[];
        let helperFn: ((...a: unknown[]) => unknown) | null = null;
        for (const fp of loadedHelperPaths) {
          try {
            delete require.cache[require.resolve(fp)];
            const mod = require(fp);
            if (typeof mod === 'object' && typeof mod[helperName] === 'function') {
              helperFn = mod[helperName];
              break;
            }
          } catch { /* skip */ }
        }

        if (!helperFn) {
          helperDocsPanel?.webview.postMessage({ type: 'tryResult', helperName, result: null, error: 'Helper not found in any loaded file' });
          return;
        }

        try {
          const result = String(helperFn(...args));
          helperDocsPanel?.webview.postMessage({ type: 'tryResult', helperName, result, error: null });
          if (msgType === 'tryAndSpeak') {
            await synthesizeAndSend(result, 'speakResult', helperName, 'helperName');
          }
        } catch (err) {
          helperDocsPanel?.webview.postMessage({ type: 'tryResult', helperName, result: null, error: (err as Error).message });
        }
        return;
      }

      // Try block helper (template + context JSON)
      if (msgType === 'tryBlockHelper' || msgType === 'tryBlockAndSpeak') {
        const template = msg.template as string;
        const contextStr = msg.context as string;

        // Register all loaded helpers into a temporary Handlebars instance
        const hbs = Handlebars.create();
        for (const fp of loadedHelperPaths) {
          try {
            delete require.cache[require.resolve(fp)];
            const mod = require(fp);
            if (typeof mod === 'object') {
              for (const [name, fn] of Object.entries(mod)) {
                if (typeof fn === 'function') { hbs.registerHelper(name, fn as Handlebars.HelperDelegate); }
              }
            }
          } catch { /* skip */ }
        }

        try {
          const ctx = contextStr ? JSON.parse(contextStr) : {};
          const compiled = hbs.compile(template);
          const result = compiled(ctx);
          helperDocsPanel?.webview.postMessage({ type: 'tryResult', helperName, result, error: null });
          if (msgType === 'tryBlockAndSpeak') {
            await synthesizeAndSend(result, 'speakResult', helperName, 'helperName');
          }
        } catch (err) {
          helperDocsPanel?.webview.postMessage({ type: 'tryResult', helperName, result: null, error: (err as Error).message });
        }
        return;
      }

      // Listen to example SSML output
      if (msgType === 'listenExample') {
        const exampleId = msg.exampleId as string;
        // exampleId format: "helperName-index" — find the helper and its example
        const dashIdx = exampleId.lastIndexOf('-');
        const hName = exampleId.substring(0, dashIdx);
        const exIdx = parseInt(exampleId.substring(dashIdx + 1), 10);

        const parsed = parseMultipleFiles(loadedHelperPaths);
        const helper = parsed.allHelpers.find(h => h.name === hName);
        if (!helper || !helper.examples[exIdx] || !helper.examples[exIdx].output) {
          helperDocsPanel?.webview.postMessage({ type: 'exampleAudio', exampleId, error: 'Example not found' });
          return;
        }

        await synthesizeAndSend(helper.examples[exIdx].output, 'exampleAudio', exampleId, 'exampleId');
        return;
      }

      // Load payload data and fill Try It inputs
      if (msgType === 'loadPayload') {
        const cfg2 = getConfig();
        const payloadPath = path.resolve(workspaceRoot, cfg2.payloadFile || 'ivr-payload.json');
        try {
          const raw = fs.readFileSync(payloadPath, 'utf8');
          const payload = JSON.parse(raw);

          // Find matching helper to get its param names
          const parsed = parseMultipleFiles(loadedHelperPaths);
          const helper = parsed.allHelpers.find(h => h.name === helperName);
          if (!helper) {
            helperDocsPanel?.webview.postMessage({ type: 'payloadFill', helperName, values: [] });
            return;
          }

          // Match param names to payload keys (case-insensitive, dot-notation support)
          const values: string[] = [];
          const paramNames = helper.paramDetails.length > 0 ? helper.paramDetails.map(p => p.name) : helper.params;
          for (const pName of paramNames) {
            // Try exact match, then case-insensitive
            let val = payload[pName];
            if (val === undefined) {
              const key = Object.keys(payload).find(k => k.toLowerCase() === pName.toLowerCase());
              if (key) { val = payload[key]; }
            }
            values.push(val !== undefined ? String(val) : '');
          }

          helperDocsPanel?.webview.postMessage({ type: 'payloadFill', helperName, values });
        } catch {
          vscode.window.showWarningMessage('Could not load payload file: ' + payloadPath);
        }
        return;
      }
    },
    undefined,
    context.subscriptions
  );

  setupWatchers(context);
}

function buildHelperDocsHtml(helpers: ParsedHelper[], filePaths: string[], fileMap: MultiFileResult['fileMap']): string {
  const fileName = filePaths.map(p => path.basename(p)).join(', ');

  // Group by @category, fall back to auto-detect
  const categoryMap = new Map<string, ParsedHelper[]>();
  for (const h of helpers) {
    const cat = h.category || (h.isBlock ? 'Conditional' : 'Utility');
    if (!categoryMap.has(cat)) { categoryMap.set(cat, []); }
    categoryMap.get(cat)!.push(h);
  }
  const categories = Array.from(categoryMap.keys());

  // Category colors/icons
  const catMeta: Record<string, { color: string; icon: string }> = {
    'SSML': { color: 'var(--green)', icon: '&#128266;' },
    'Conditional': { color: 'var(--purple)', icon: '&#128256;' },
    'Utility': { color: 'var(--accent)', icon: '&#128295;' },
  };
  function getCatMeta(cat: string) { return catMeta[cat] || { color: 'var(--fg)', icon: '&#9679;' }; }

  // Type badge colors
  function typeBadge(t: string): string {
    if (!t) { return ''; }
    const colors: Record<string, string> = { string: 'var(--green)', number: 'var(--blue)', boolean: 'var(--purple)' };
    const c = colors[t.toLowerCase()] || 'var(--fg)';
    return '<span class="type-badge" style="color:' + c + ';border-color:' + c + '33;background:' + c + '15">' + escapeHtml(t) + '</span>';
  }

  // Render param table
  function renderParamTable(h: ParsedHelper): string {
    if (h.paramDetails.length === 0 && h.params.length === 0) { return ''; }
    const rows: string[] = [];
    if (h.paramDetails.length > 0) {
      for (const p of h.paramDetails) {
        rows.push('<tr><td><code>' + escapeHtml(p.name) + '</code></td><td>' + typeBadge(p.type) + '</td><td>' + (p.required ? '<span style="color:var(--orange)">required</span>' : '<span style="opacity:0.4">optional</span>') + '</td><td>' + escapeHtml(p.description) + '</td></tr>');
      }
    } else {
      for (const p of h.params) {
        rows.push('<tr><td><code>' + escapeHtml(p) + '</code></td><td></td><td></td><td></td></tr>');
      }
    }
    return '<div class="param-section"><div class="section-label">Parameters</div><table class="param-table"><thead><tr><th>Name</th><th>Type</th><th>Required</th><th>Description</th></tr></thead><tbody>' + rows.join('') + '</tbody></table></div>';
  }

  // Render examples (with listen button for SSML outputs)
  function renderExamples(h: ParsedHelper): string {
    if (h.examples.length === 0 && !h.example) { return ''; }
    const rows: string[] = [];
    const isSSML = (h.category || '').toUpperCase() === 'SSML';
    if (h.examples.length > 0) {
      for (let i = 0; i < h.examples.length; i++) {
        const ex = h.examples[i];
        const listenBtn = (isSSML && ex.output) ? '<button class="listen-btn" onclick="listenExample(\'' + h.name + '-' + i + '\', this)" title="Listen with Polly">&#9654; Listen</button><audio id="ex-audio-' + h.name + '-' + i + '" style="display:none"></audio>' : '';
        rows.push('<div class="example-pair"><div class="ex-col"><div class="section-label">Input</div><pre class="copyable" onclick="copyPre(this)">' + escapeHtml(ex.input) + '</pre></div>' + (ex.output ? '<div class="ex-col"><div class="section-label">Output' + listenBtn + '</div><pre class="ex-output">' + escapeHtml(ex.output) + '</pre></div>' : '') + '</div>');
      }
    } else if (h.example) {
      rows.push('<div class="example-pair"><div class="ex-col"><div class="section-label">Usage</div><pre class="copyable" onclick="copyPre(this)">' + escapeHtml(h.example) + '</pre></div></div>');
    }
    return rows.join('');
  }

  // Render try-it section (supports both inline and block helpers)
  function renderTryIt(h: ParsedHelper): string {
    if (h.isBlock) {
      // Block helper: template editor + JSON context
      const placeholderTemplate = '{{#' + h.name + (h.params.length ? ' ' + h.params.map(p => '"value"').join(' ') : '') + '}}\\nContent when true\\n{{else}}\\nContent when false\\n{{/' + h.name + '}}';
      const placeholderCtx = h.params.length > 0 ? '{ "' + h.params[0] + '": "test" }' : '{}';
      return '<div class="try-section" id="try-' + h.name + '">' +
        '<div class="section-label">Try It</div>' +
        '<div style="margin:6px 0"><label style="font-size:0.72em;text-transform:uppercase;letter-spacing:0.5px;opacity:0.5">Template</label>' +
        '<textarea class="try-template-input" data-helper="' + h.name + '" placeholder="' + escapeHtml(placeholderTemplate) + '">' + escapeHtml(placeholderTemplate.replace(/\\n/g, '\n')) + '</textarea></div>' +
        '<div style="margin:6px 0"><label style="font-size:0.72em;text-transform:uppercase;letter-spacing:0.5px;opacity:0.5">Context JSON</label>' +
        '<textarea class="try-context-input" data-helper="' + h.name + '" placeholder=\'{"key": "value"}\'>' + escapeHtml(placeholderCtx) + '</textarea></div>' +
        '<div class="try-btn-row">' +
        '<button class="try-btn" onclick="tryBlockHelper(\'' + h.name + '\')">Run</button>' +
        '<button class="try-btn speak-btn" onclick="tryBlockAndSpeak(\'' + h.name + '\')">&#9654; Run &amp; Speak</button>' +
        '</div>' +
        '<div class="try-result" id="result-' + h.name + '" style="display:none"></div>' +
        '<audio id="audio-' + h.name + '" style="display:none"></audio>' +
        '</div>';
    }
    // Inline helper: parameter inputs + optional payload fill
    const inputs: string[] = [];
    if (h.paramDetails.length > 0) {
      for (const p of h.paramDetails) {
        inputs.push('<div class="try-input-group"><label>' + escapeHtml(p.name) + ' <span style="opacity:0.4">(' + escapeHtml(p.type) + ')</span></label><input type="text" class="try-input" data-param="' + escapeHtml(p.name) + '" placeholder="' + escapeHtml(p.description || p.name) + '" /></div>');
      }
    } else {
      for (const p of h.params) {
        inputs.push('<div class="try-input-group"><label>' + escapeHtml(p) + '</label><input type="text" class="try-input" placeholder="' + escapeHtml(p) + '" /></div>');
      }
    }
    return '<div class="try-section" id="try-' + h.name + '">' +
      '<div class="section-label">Try It <button class="fill-btn" onclick="fillFromPayload(\'' + h.name + '\')" title="Fill inputs from payload JSON">Fill from Payload</button></div>' +
      '<div class="try-inputs">' + inputs.join('') + '</div>' +
      '<div class="try-btn-row">' +
      '<button class="try-btn" onclick="tryHelper(\'' + h.name + '\')">Run</button>' +
      '<button class="try-btn speak-btn" onclick="tryAndSpeak(\'' + h.name + '\')">&#9654; Run &amp; Speak</button>' +
      '</div>' +
      '<div class="try-result" id="result-' + h.name + '" style="display:none"></div>' +
      '<audio id="audio-' + h.name + '" style="display:none"></audio>' +
      '</div>';
  }

  // Build raw SSML template string with {{param}} placeholders for copy
  function getRawTemplate(h: ParsedHelper): string {
    if (h.examples.length > 0 && h.examples[0].output) {
      // Use first example output as the template pattern, replacing literal values with {{param}} placeholders
      return h.examples[0].output;
    }
    // Fallback: just the handlebars call
    return '{{' + h.name + (h.params.length ? ' ' + h.params.join(' ') : '') + '}}';
  }

  // Render a helper card
  function renderCard(h: ParsedHelper): string {
    const sig = h.isBlock ? '{{#' + h.name + (h.params.length ? ' ' + h.params.join(' ') : '') + '}}' : '{{' + h.name + (h.params.length ? ' ' + h.params.join(' ') : '') + '}}';
    const copyText = h.isBlock ? sig + '...{{/' + h.name + '}}' : sig;
    const badge = h.isBlock ? '<span class="badge block-badge">Block</span>' : '<span class="badge inline-badge">Inline</span>';
    const retBadge = h.returnsType ? typeBadge(h.returnsType) : '';
    const copyBtn = '<button class="copy-btn" onclick="copySnippet(this, \'' + escapeHtml(copyText).replace(/'/g, '\\&#039;') + '\')">Copy Usage</button>';

    // "Copy Raw" — copies the raw SSML output template
    const rawTemplate = getRawTemplate(h);
    const srcFile = h.sourceFile;
    const srcBadge = srcFile ? '<span class="source-file-badge">' + escapeHtml(srcFile) + '</span>' : '';
    const copyRawBtn = (h.examples.length > 0 && h.examples[0].output)
      ? '<button class="copy-btn copy-raw-btn" onclick="copySnippet(this, \'' + escapeHtml(rawTemplate).replace(/'/g, '\\&#039;').replace(/"/g, '&quot;') + '\')">Copy Raw SSML</button>'
      : '';

    // "Copy with <speak>" — wraps the usage in speak tags (SSML helpers only)
    const isSSML = (h.category || '').toUpperCase() === 'SSML';
    const copySpeakBtn = isSSML
      ? '<button class="copy-btn copy-speak-btn" onclick="copySnippet(this, \'<speak>' + escapeHtml(copyText).replace(/'/g, '\\&#039;') + '</speak>\')">Copy with &lt;speak&gt;</button>'
      : '';

    // Deprecation badge
    const deprecBadge = h.deprecated ? '<span class="badge deprecated-badge">Deprecated</span>' : '';

    // Since badge
    const sinceBadge = h.since ? '<span class="since-badge">v' + escapeHtml(h.since) + '</span>' : '';

    const cardClass = 'helper-card' + (h.deprecated ? ' deprecated-card' : '');

    let card = '<div class="' + cardClass + '" id="helper-' + h.name + '" data-name="' + h.name + '" data-cat="' + escapeHtml(h.category || (h.isBlock ? 'Conditional' : 'Utility')) + '">';
    card += '<div class="helper-header"><span class="helper-name">' + escapeHtml(sig) + '</span>' + srcBadge + badge + deprecBadge + sinceBadge + retBadge + copyBtn + copySpeakBtn + copyRawBtn + '</div>';

    // Deprecation warning message
    if (h.deprecated && h.deprecatedMessage) {
      card += '<div class="deprecated-msg">&#9888; Deprecated: ' + escapeHtml(h.deprecatedMessage) + '</div>';
    } else if (h.deprecated) {
      card += '<div class="deprecated-msg">&#9888; This helper is deprecated and may be removed in a future version.</div>';
    }

    card += h.description ? '<p class="helper-desc">' + escapeHtml(h.description) + '</p>' : '';
    if (h.returns) { card += '<div class="returns-info"><span class="section-label" style="display:inline">Returns:</span> ' + escapeHtml(h.returns) + '</div>'; }
    card += renderParamTable(h);
    card += renderExamples(h);

    // See also links
    if (h.see.length > 0) {
      const seeLinks = h.see.map(s => '<a onclick="scrollToHelper(\'' + escapeHtml(s) + '\')">' + escapeHtml('{{' + s + '}}') + '</a>').join(', ');
      card += '<div class="see-also"><span class="section-label" style="display:inline">See also:</span> ' + seeLinks + '</div>';
    } else {
      // Auto-suggest related helpers from same category
      const sameCat = helpers.filter(o => o.name !== h.name && (o.category || (o.isBlock ? 'Conditional' : 'Utility')) === (h.category || (h.isBlock ? 'Conditional' : 'Utility')));
      if (sameCat.length > 0 && sameCat.length <= 5) {
        const autoLinks = sameCat.map(o => '<a onclick="scrollToHelper(\'' + escapeHtml(o.name) + '\')">' + escapeHtml('{{' + o.name + '}}') + '</a>').join(', ');
        card += '<div class="see-also"><span class="section-label" style="display:inline">Related:</span> ' + autoLinks + '</div>';
      }
    }

    card += renderTryIt(h);
    card += '</div>';
    return card;
  }

  // CSS
  const css = [
    '<style>',
    ':root { --bg: var(--vscode-editor-background, #1e1e1e); --fg: var(--vscode-editor-foreground, #d4d4d4); --accent: var(--vscode-textLink-foreground, #3794ff); --card-bg: var(--vscode-editorWidget-background, #252526); --border: var(--vscode-widget-border, #454545); --badge-bg: var(--vscode-badge-background, #4d4d4d); --badge-fg: var(--vscode-badge-foreground, #fff); --green: #4ec9b0; --orange: #ce9178; --purple: #c586c0; --blue: #569cd6; --yellow: #dcdcaa; --red: #f14c4c; }',
    '* { box-sizing: border-box; margin: 0; padding: 0; }',
    'body { font-family: var(--vscode-font-family, system-ui); background: var(--bg); color: var(--fg); padding: 20px; line-height: 1.6; }',
    'h1 { font-size: 1.5em; margin-bottom: 2px; color: var(--accent); }',
    'h1 small { font-size: 0.55em; color: var(--fg); opacity: 0.6; display: block; font-weight: normal; margin-top: 2px; }',
    'h2 { font-size: 1.1em; margin: 24px 0 12px; padding-bottom: 6px; border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 8px; }',
    '.summary { display: flex; gap: 12px; flex-wrap: wrap; margin: 16px 0; }',
    '.stat { background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; padding: 10px 16px; flex: 1; min-width: 100px; }',
    '.stat-num { font-size: 1.6em; font-weight: 700; color: var(--accent); }',
    '.stat-label { font-size: 0.75em; text-transform: uppercase; letter-spacing: 0.5px; opacity: 0.6; }',
    // Search
    '.search-bar { width: 100%; padding: 8px 12px; background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; color: var(--fg); font-size: 0.9em; outline: none; margin-bottom: 12px; }',
    '.search-bar:focus { border-color: var(--accent); }',
    // Tabs
    '.tab-bar { display: flex; gap: 4px; flex-wrap: wrap; margin-bottom: 16px; position: sticky; top: 0; background: var(--bg); padding: 8px 0; z-index: 10; }',
    '.tab-btn { padding: 5px 14px; border: 1px solid var(--border); border-radius: 6px; background: transparent; color: var(--fg); font-size: 0.8em; cursor: pointer; transition: all 0.2s; }',
    '.tab-btn:hover { border-color: var(--accent); color: var(--accent); }',
    '.tab-btn.active { background: var(--accent); color: #fff; border-color: var(--accent); }',
    '.tab-count { font-size: 0.8em; opacity: 0.6; margin-left: 4px; }',
    // Cards
    '.helper-card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; padding: 16px 20px; margin: 10px 0; transition: border-color 0.2s; }',
    '.helper-card:hover { border-color: var(--accent); }',
    '.helper-header { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }',
    '.helper-name { font-family: var(--vscode-editor-fontFamily, monospace); font-size: 1.05em; font-weight: 700; color: var(--yellow); }',
    '.helper-desc { font-size: 0.9em; opacity: 0.85; margin-bottom: 10px; }',
    '.badge { display: inline-block; padding: 1px 7px; border-radius: 10px; font-size: 0.7em; font-weight: 600; }',
    '.inline-badge { background: rgba(78,201,176,0.15); color: var(--green); }',
    '.block-badge { background: rgba(197,134,192,0.15); color: var(--purple); }',
    '.type-badge { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 0.7em; font-weight: 600; font-family: var(--vscode-editor-fontFamily, monospace); border: 1px solid; }',
    '.returns-info { font-size: 0.85em; margin-bottom: 8px; opacity: 0.8; }',
    // Section labels
    '.section-label { font-size: 0.72em; text-transform: uppercase; letter-spacing: 0.5px; opacity: 0.5; margin-bottom: 4px; font-weight: 600; }',
    // Param table
    '.param-section { margin: 10px 0; }',
    '.param-table { width: 100%; border-collapse: collapse; font-size: 0.85em; }',
    '.param-table th { text-align: left; padding: 5px 10px; background: rgba(255,255,255,0.03); font-weight: 600; font-size: 0.78em; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 1px solid var(--border); }',
    '.param-table td { padding: 6px 10px; border-bottom: 1px solid rgba(255,255,255,0.04); }',
    '.param-table td code { font-family: var(--vscode-editor-fontFamily, monospace); color: var(--blue); background: rgba(86,156,214,0.1); padding: 1px 5px; border-radius: 3px; }',
    // Examples
    '.example-pair { display: flex; gap: 10px; margin: 8px 0; flex-wrap: wrap; }',
    '.ex-col { flex: 1; min-width: 200px; }',
    'pre { background: rgba(0,0,0,0.2); border: 1px solid var(--border); border-radius: 6px; padding: 8px 12px; font-family: var(--vscode-editor-fontFamily, monospace); font-size: 0.85em; line-height: 1.5; overflow-x: auto; color: var(--orange); }',
    '.ex-output { color: var(--green); }',
    'pre.copyable { cursor: pointer; position: relative; }',
    'pre.copyable:hover { border-color: var(--accent); }',
    'pre.copyable::after { content: "click to copy"; position: absolute; top: 4px; right: 6px; font-size: 0.7em; opacity: 0; transition: opacity 0.2s; color: var(--accent); }',
    'pre.copyable:hover::after { opacity: 0.7; }',
    // Try it
    '.try-section { margin-top: 12px; padding-top: 12px; border-top: 1px solid rgba(255,255,255,0.06); }',
    '.try-inputs { display: flex; gap: 8px; flex-wrap: wrap; margin: 6px 0; }',
    '.try-input-group { flex: 1; min-width: 140px; }',
    '.try-input-group label { display: block; font-size: 0.72em; text-transform: uppercase; letter-spacing: 0.5px; opacity: 0.5; margin-bottom: 3px; }',
    '.try-input { width: 100%; padding: 5px 8px; background: var(--bg); border: 1px solid var(--border); border-radius: 5px; color: var(--fg); font-family: var(--vscode-editor-fontFamily, monospace); font-size: 0.85em; outline: none; }',
    '.try-input:focus { border-color: var(--accent); }',
    '.try-btn-row { display: flex; gap: 8px; margin-top: 6px; }',
    '.try-btn { padding: 4px 16px; background: var(--accent); color: #fff; border: none; border-radius: 5px; font-size: 0.82em; font-weight: 600; cursor: pointer; }',
    '.try-btn:hover { opacity: 0.85; }',
    '.speak-btn { background: var(--green); }',
    '.copy-raw-btn { border-color: var(--green); color: var(--green); }',
    '.copy-raw-btn:hover { background: rgba(78,201,176,0.1); }',
    '.try-result { margin-top: 8px; padding: 8px 12px; border-radius: 6px; font-family: var(--vscode-editor-fontFamily, monospace); font-size: 0.85em; }',
    '.try-result.success { background: rgba(78,201,176,0.1); border: 1px solid rgba(78,201,176,0.3); color: var(--green); }',
    '.try-result.error { background: rgba(241,76,76,0.1); border: 1px solid rgba(241,76,76,0.3); color: var(--red); }',
    // Copy button
    '.copy-btn { margin-left: auto; padding: 2px 10px; background: transparent; border: 1px solid var(--border); border-radius: 4px; color: var(--fg); font-size: 0.72em; cursor: pointer; opacity: 0.6; transition: all 0.2s; }',
    '.copy-btn:hover { opacity: 1; border-color: var(--accent); color: var(--accent); }',
    '.copy-btn.copied { border-color: var(--green); color: var(--green); opacity: 1; }',
    // Source
    '.source-toggle { margin-top: 24px; }',
    '.source-toggle summary { cursor: pointer; font-size: 0.85em; opacity: 0.6; }',
    '.source-block { max-height: 400px; overflow: auto; margin-top: 8px; }',
    '.source-block pre { color: var(--fg); font-size: 0.8em; }',
    // Toast
    '.toast { position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); background: var(--card-bg); border: 1px solid var(--border); border-radius: 6px; padding: 6px 16px; font-size: 0.85em; opacity: 0; transition: opacity 0.3s; pointer-events: none; z-index: 100; }',
    '.toast.show { opacity: 1; }',
    '.file-chip { display: inline-flex; align-items: center; gap: 6px; background: var(--card-bg); border: 1px solid var(--border); border-radius: 6px; padding: 4px 10px; font-size: 0.82em; font-family: var(--vscode-editor-fontFamily, monospace); }',
    '.chip-remove { background: none; border: none; color: var(--red); cursor: pointer; font-size: 1.1em; padding: 0 2px; opacity: 0.6; }',
    '.chip-remove:hover { opacity: 1; }',
    '.add-file-btn { padding: 4px 14px; background: transparent; border: 1px dashed var(--border); border-radius: 6px; color: var(--accent); font-size: 0.82em; cursor: pointer; transition: all 0.2s; }',
    '.add-file-btn:hover { border-color: var(--accent); background: rgba(55,148,255,0.08); }',
    '.source-file-badge { font-size: 0.65em; padding: 1px 6px; border-radius: 4px; background: rgba(255,255,255,0.05); border: 1px solid var(--border); color: var(--fg); opacity: 0.5; margin-left: 4px; font-family: var(--vscode-editor-fontFamily, monospace); }',
    // Cheat sheet
    '.cheat-sheet { background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; padding: 12px 16px; margin: 12px 0; }',
    '.cheat-sheet summary { cursor: pointer; font-weight: 600; font-size: 0.9em; }',
    '.cheat-table { width: 100%; border-collapse: collapse; font-size: 0.82em; margin-top: 8px; }',
    '.cheat-table th { text-align: left; padding: 4px 10px; font-size: 0.78em; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 1px solid var(--border); opacity: 0.6; }',
    '.cheat-table td { padding: 4px 10px; border-bottom: 1px solid rgba(255,255,255,0.04); font-family: var(--vscode-editor-fontFamily, monospace); }',
    '.cheat-table tr { cursor: pointer; transition: background 0.15s; }',
    '.cheat-table tbody tr:hover { background: rgba(55,148,255,0.08); }',
    '.cheat-table .cat-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; }',
    // Deprecated
    '.deprecated-card { opacity: 0.6; border-left: 3px solid var(--red); }',
    '.deprecated-badge { background: rgba(241,76,76,0.15); color: var(--red); }',
    '.deprecated-msg { font-size: 0.82em; color: var(--red); margin-bottom: 8px; padding: 4px 8px; background: rgba(241,76,76,0.08); border-radius: 4px; }',
    '.since-badge { background: rgba(86,156,214,0.15); color: var(--blue); font-size: 0.65em; padding: 1px 6px; border-radius: 10px; }',
    // See also
    '.see-also { font-size: 0.82em; margin: 8px 0; }',
    '.see-also a { color: var(--accent); text-decoration: none; cursor: pointer; }',
    '.see-also a:hover { text-decoration: underline; }',
    // Copy speak wrapper
    '.copy-speak-btn { border-color: var(--orange); color: var(--orange); }',
    '.copy-speak-btn:hover { background: rgba(206,145,120,0.1); }',
    // Block try-it
    '.try-template-input { width: 100%; min-height: 60px; padding: 8px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; color: var(--fg); font-family: var(--vscode-editor-fontFamily, monospace); font-size: 0.85em; resize: vertical; outline: none; }',
    '.try-template-input:focus { border-color: var(--accent); }',
    '.try-context-input { width: 100%; min-height: 40px; padding: 8px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; color: var(--fg); font-family: var(--vscode-editor-fontFamily, monospace); font-size: 0.85em; resize: vertical; outline: none; }',
    '.try-context-input:focus { border-color: var(--accent); }',
    // Listen button
    '.listen-btn { background: none; border: 1px solid var(--green); color: var(--green); padding: 1px 8px; border-radius: 4px; font-size: 0.72em; cursor: pointer; margin-left: 8px; transition: all 0.2s; }',
    '.listen-btn:hover { background: rgba(78,201,176,0.1); }',
    '.listen-btn.loading { opacity: 0.5; pointer-events: none; }',
    // Guide section
    '.guide-section { background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; margin: 16px 0; }',
    '.guide-section summary { cursor: pointer; font-weight: 600; padding: 12px 16px; font-size: 0.95em; }',
    '.guide-content { padding: 0 16px 16px; font-size: 0.88em; line-height: 1.7; }',
    '.guide-content h3 { font-size: 0.95em; margin: 14px 0 6px; color: var(--accent); }',
    '.guide-content code { background: rgba(0,0,0,0.2); padding: 1px 5px; border-radius: 3px; font-family: var(--vscode-editor-fontFamily, monospace); font-size: 0.92em; }',
    '.guide-content pre { margin: 8px 0; }',
    '.guide-content ul { margin: 4px 0; padding-left: 20px; }',
    '.guide-content li { margin: 2px 0; }',
    // Payload picker
    '.payload-row { display: flex; gap: 8px; align-items: center; margin-bottom: 6px; }',
    '.payload-select { padding: 4px 8px; background: var(--bg); border: 1px solid var(--border); border-radius: 4px; color: var(--fg); font-family: var(--vscode-editor-fontFamily, monospace); font-size: 0.82em; outline: none; flex: 1; }',
    '.payload-select:focus { border-color: var(--accent); }',
    '.fill-btn { padding: 3px 10px; background: transparent; border: 1px solid var(--accent); border-radius: 4px; color: var(--accent); font-size: 0.72em; cursor: pointer; white-space: nowrap; }',
    '.fill-btn:hover { background: rgba(55,148,255,0.08); }',
    // Export bar
    '.export-bar { display: flex; gap: 8px; margin: 12px 0; }',
    '.export-btn { padding: 5px 14px; background: transparent; border: 1px solid var(--border); border-radius: 6px; color: var(--fg); font-size: 0.82em; cursor: pointer; transition: all 0.2s; }',
    '.export-btn:hover { border-color: var(--accent); color: var(--accent); }',
    // Keyboard shortcut hint
    '.kbd { display: inline-block; padding: 1px 5px; border: 1px solid var(--border); border-radius: 3px; font-size: 0.75em; font-family: var(--vscode-editor-fontFamily, monospace); background: rgba(255,255,255,0.04); margin: 0 2px; }',
    '.shortcut-hint { font-size: 0.75em; opacity: 0.4; margin-left: 8px; }',
    // Print styles
    '@media print { body { background: #fff; color: #000; } .tab-bar, .try-section, .search-bar, .export-bar, .add-file-btn, .chip-remove, .copy-btn, .listen-btn, .shortcut-hint, .toast, .guide-section { display: none !important; } .helper-card { border: 1px solid #ccc; break-inside: avoid; } .category-section { display: block !important; } pre { background: #f5f5f5; border-color: #ccc; } .stat { border-color: #ccc; } .cheat-sheet { border-color: #ccc; } }',
    '</style>',
  ].join('\n');

  // Build body
  const body: string[] = [];
  body.push('<h1>Helper Documentation<small>' + escapeHtml(fileName) + ' &mdash; ' + helpers.length + ' helper' + (helpers.length !== 1 ? 's' : '') + ' found</small></h1>');

  // Stats
  body.push('<div class="summary">');
  body.push('<div class="stat"><div class="stat-num">' + helpers.length + '</div><div class="stat-label">Total Helpers</div></div>');
  for (const cat of categories) {
    const m = getCatMeta(cat);
    body.push('<div class="stat"><div class="stat-num" style="color:' + m.color + '">' + categoryMap.get(cat)!.length + '</div><div class="stat-label">' + escapeHtml(cat) + '</div></div>');
  }
  body.push('</div>');

  // Export bar
  body.push('<div class="export-bar">');
  body.push('<button class="export-btn" onclick="exportMarkdown()">Export as Markdown</button>');
  body.push('<button class="export-btn" onclick="window.print()">Print View</button>');
  body.push('<span class="shortcut-hint"><span class="kbd">/</span> search &middot; <span class="kbd">J</span>/<span class="kbd">K</span> navigate &middot; <span class="kbd">Esc</span> clear</span>');
  body.push('</div>');

  // Cheat sheet
  if (helpers.length > 0) {
    body.push('<details class="cheat-sheet" open>');
    body.push('<summary>Quick Reference</summary>');
    body.push('<table class="cheat-table"><thead><tr><th>Helper</th><th>Category</th><th>Type</th><th>Description</th></tr></thead><tbody>');
    for (const h of helpers) {
      const cat = h.category || (h.isBlock ? 'Conditional' : 'Utility');
      const m = getCatMeta(cat);
      const sig = h.isBlock ? '{{#' + h.name + '}}' : '{{' + h.name + '}}';
      const depIcon = h.deprecated ? ' <span style="color:var(--red)" title="Deprecated">&#9888;</span>' : '';
      body.push('<tr onclick="scrollToHelper(\'' + h.name + '\')"><td>' + escapeHtml(sig) + depIcon + '</td><td><span class="cat-dot" style="background:' + m.color + '"></span>' + escapeHtml(cat) + '</td><td>' + (h.isBlock ? 'Block' : 'Inline') + '</td><td style="font-family:inherit;opacity:0.7">' + escapeHtml(h.description.substring(0, 80)) + (h.description.length > 80 ? '...' : '') + '</td></tr>');
    }
    body.push('</tbody></table></details>');
  }

  // Search
  body.push('<input class="search-bar" id="search-bar" type="text" placeholder="Search helpers...  (press / to focus)" oninput="filterHelpers(this.value)" />');

  // Tabs
  if (helpers.length > 0) {
    body.push('<div class="tab-bar">');
    body.push('<button class="tab-btn active" data-tab="all" onclick="switchTab(\'all\')">All<span class="tab-count">' + helpers.length + '</span></button>');
    for (const cat of categories) {
      const m = getCatMeta(cat);
      body.push('<button class="tab-btn" data-tab="' + escapeHtml(cat) + '" onclick="switchTab(\'' + escapeHtml(cat) + '\')" style="--tab-color:' + m.color + '">' + escapeHtml(cat) + '<span class="tab-count">' + categoryMap.get(cat)!.length + '</span></button>');
    }
    body.push('</div>');

    // Cards grouped by category
    for (const cat of categories) {
      const m = getCatMeta(cat);
      body.push('<div class="category-section" data-cat="' + escapeHtml(cat) + '">');
      body.push('<h2 style="color:' + m.color + '"><span style="margin-right:4px">' + m.icon + '</span> ' + escapeHtml(cat) + ' <span style="font-size:0.7em;opacity:0.5;font-weight:normal">' + categoryMap.get(cat)!.length + '</span></h2>');
      for (const h of categoryMap.get(cat)!) {
        body.push(renderCard(h));
      }
      body.push('</div>');
    }
  } else {
    body.push('<div style="text-align:center;padding:40px;opacity:0.5"><h2 style="border:none;justify-content:center">No helpers found</h2><p>Make sure your helpers file exports an object of functions.</p></div>');
  }

  // Writing Your Own Helper guide
  body.push('<details class="guide-section">');
  body.push('<summary>Writing Your Own Helper</summary>');
  body.push('<div class="guide-content">');
  body.push('<h3>Export Patterns</h3>');
  body.push('<p>Your helper file can use either of two export patterns:</p>');
  body.push('<p><strong>Pattern A &mdash; Object export</strong> (recommended):</p>');
  body.push('<pre>module.exports = {\n  myHelper(param1, param2) {\n    return `result: ${param1}`;\n  },\n};</pre>');
  body.push('<p><strong>Pattern B &mdash; Function export</strong> (for advanced registration):</p>');
  body.push('<pre>module.exports = (Handlebars) =&gt; {\n  Handlebars.registerHelper(\'myHelper\', function(param1) {\n    return new Handlebars.SafeString(`&lt;speak&gt;${param1}&lt;/speak&gt;`);\n  });\n};</pre>');
  body.push('<h3>JSDoc Tags for Auto-Documentation</h3>');
  body.push('<p>Add JSDoc comments above each helper to generate rich documentation in this panel:</p>');
  body.push('<pre>/**\n * Short description of what the helper does.\n *\n * @category SSML|Conditional|Utility\n * @param {string} name - Description of the param\n * @param {number} [optionalParam] - Brackets = optional\n * @returns {string} What the helper returns\n * @example {{myHelper "hello"}}\n * @output &lt;say-as interpret-as="characters"&gt;hello&lt;/say-as&gt;\n * @since 1.2.0\n * @see otherHelper\n * @deprecated Use newHelper instead\n */</pre>');
  body.push('<h3>Inline vs. Block Helpers</h3>');
  body.push('<ul>');
  body.push('<li><strong>Inline helpers</strong> return a value: <code>{{myHelper arg}}</code></li>');
  body.push('<li><strong>Block helpers</strong> accept an <code>options</code> parameter and wrap content:<br/><code>{{#myBlock arg}}...{{else}}...{{/myBlock}}</code></li>');
  body.push('<li>Block helpers use <code>options.fn(this)</code> for the main block and <code>options.inverse(this)</code> for the <code>{{else}}</code> block</li>');
  body.push('</ul>');
  body.push('<h3>Starter Template</h3>');
  body.push('<pre class="copyable" onclick="copyPre(this)">/**\n * TODO: describe your helper.\n *\n * @category Utility\n * @param {string} value - The input value\n * @returns {string} The transformed value\n * @example {{myNewHelper "test"}}\n * @output test\n */\nmyNewHelper(value) {\n  return String(value);\n},</pre>');
  body.push('</div></details>');

  // Loaded files bar with add/remove
  body.push('<h2>Loaded Files</h2>');
  body.push('<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">');
  for (const fm of fileMap) {
    body.push('<div class="file-chip"><span>' + escapeHtml(fm.fileName) + '</span> <span class="badge">' + fm.helpers.length + '</span>');
    if (fileMap.length > 1) {
      body.push('<button class="chip-remove" onclick="removeFile(\'' + escapeHtml(fm.filePath).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + '\')">&times;</button>');
    }
    body.push('</div>');
  }
  body.push('<button class="add-file-btn" onclick="addFile()">+ Add File</button>');
  body.push('</div>');

  // Source toggles per file
  for (const fm of fileMap) {
    body.push('<details class="source-toggle"><summary>View raw source &mdash; ' + escapeHtml(fm.fileName) + '</summary><div class="source-block"><pre>' + escapeHtml(fm.rawSource) + '</pre></div></details>');
  }

  // Build helpers data for JS (used by export, payload fill, etc.)
  const helpersJson = JSON.stringify(helpers.map(h => ({
    name: h.name, params: h.params, description: h.description, category: h.category || (h.isBlock ? 'Conditional' : 'Utility'),
    isBlock: h.isBlock, examples: h.examples, deprecated: h.deprecated, since: h.since,
  })));

  // Script
  const script = '<div class="toast" id="toast"></div><script>' +
    'var vscode=acquireVsCodeApi();' +
    'var helpersData=' + helpersJson + ';' +
    'var payloadData=null;' +
    'function showToast(t){var e=document.getElementById("toast");e.textContent=t;e.classList.add("show");setTimeout(function(){e.classList.remove("show")},1500);}' +
    'function copySnippet(btn,text){navigator.clipboard.writeText(text).then(function(){var orig=btn.textContent;btn.textContent="Copied!";btn.classList.add("copied");showToast("Copied!");setTimeout(function(){btn.textContent=orig;btn.classList.remove("copied")},1500)});}' +
    'function copyPre(el){var t=el.textContent;navigator.clipboard.writeText(t).then(function(){showToast("Copied!")});}' +
    'function switchTab(cat){document.querySelectorAll(".tab-btn").forEach(function(b){b.classList.remove("active")});document.querySelector("[data-tab=\\""+cat+"\\"]").classList.add("active");document.querySelectorAll(".category-section").forEach(function(s){s.style.display=(cat==="all"||s.dataset.cat===cat)?"block":"none"});}' +
    'function filterHelpers(q){q=q.toLowerCase();document.querySelectorAll(".helper-card").forEach(function(c){c.style.display=c.dataset.name.toLowerCase().includes(q)?"block":"none"});document.querySelectorAll(".category-section").forEach(function(s){var vis=s.querySelectorAll(".helper-card[style*=block]").length||!q;s.style.display=vis?"block":"none"});}' +
    'function addFile(){vscode.postMessage({type:"addFile"});}' +
    'function removeFile(fp){vscode.postMessage({type:"removeFile",filePath:fp});}' +
    // Scroll to helper (for cheat sheet + see also)
    'function scrollToHelper(name){var el=document.getElementById("helper-"+name);if(el){el.scrollIntoView({behavior:"smooth",block:"center"});el.style.boxShadow="0 0 0 2px var(--accent)";setTimeout(function(){el.style.boxShadow=""},2000);}}' +
    // Inline helper try-it
    'function getTriArgs(name){var el=document.getElementById("try-"+name);var inputs=el.querySelectorAll(".try-input");var args=[];inputs.forEach(function(inp){args.push(inp.value)});return args;}' +
    'function tryHelper(name){var args=getTriArgs(name);var res=document.getElementById("result-"+name);res.style.display="block";res.className="try-result";res.textContent="Running...";vscode.postMessage({type:"tryHelper",helperName:name,args:args});}' +
    'function tryAndSpeak(name){var args=getTriArgs(name);var res=document.getElementById("result-"+name);res.style.display="block";res.className="try-result";res.textContent="Running & sending to Polly...";vscode.postMessage({type:"tryAndSpeak",helperName:name,args:args});}' +
    // Block helper try-it
    'function tryBlockHelper(name){var el=document.getElementById("try-"+name);var tpl=el.querySelector(".try-template-input").value;var ctx=el.querySelector(".try-context-input").value;var res=document.getElementById("result-"+name);res.style.display="block";res.className="try-result";res.textContent="Running...";vscode.postMessage({type:"tryBlockHelper",helperName:name,template:tpl,context:ctx});}' +
    'function tryBlockAndSpeak(name){var el=document.getElementById("try-"+name);var tpl=el.querySelector(".try-template-input").value;var ctx=el.querySelector(".try-context-input").value;var res=document.getElementById("result-"+name);res.style.display="block";res.className="try-result";res.textContent="Running & sending to Polly...";vscode.postMessage({type:"tryBlockAndSpeak",helperName:name,template:tpl,context:ctx});}' +
    // Listen to example output
    'function listenExample(id,btn){btn.classList.add("loading");btn.textContent="Loading...";vscode.postMessage({type:"listenExample",exampleId:id});}' +
    // Fill from payload
    'function fillFromPayload(name){vscode.postMessage({type:"loadPayload",helperName:name});}' +
    // Export as Markdown
    'function exportMarkdown(){var md="# Helper Documentation\\n\\n";for(var i=0;i<helpersData.length;i++){var h=helpersData[i];var sig=h.isBlock?"{{#"+h.name+"}}":"{{"+h.name+(h.params.length?" "+h.params.join(" "):"")+"}}";;md+="## "+sig+"\\n\\n";if(h.deprecated)md+="> **Deprecated**\\n\\n";if(h.since)md+="*Since v"+h.since+"*\\n\\n";if(h.description)md+=h.description+"\\n\\n";md+="**Category:** "+h.category+"  \\n";md+="**Type:** "+(h.isBlock?"Block":"Inline")+"\\n\\n";if(h.examples.length>0){md+="### Examples\\n\\n";for(var j=0;j<h.examples.length;j++){md+="```handlebars\\n"+h.examples[j].input+"\\n```\\n";if(h.examples[j].output)md+="Output: `"+h.examples[j].output+"`\\n\\n"}}md+="---\\n\\n"}navigator.clipboard.writeText(md).then(function(){showToast("Markdown copied to clipboard!")});}' +
    // Keyboard shortcuts
    'document.addEventListener("keydown",function(e){' +
    'var tag=document.activeElement.tagName.toLowerCase();' +
    'if(tag==="input"||tag==="textarea"){if(e.key==="Escape"){document.activeElement.blur();var sb=document.getElementById("search-bar");sb.value="";filterHelpers("");}return;}' +
    'if(e.key==="/"){e.preventDefault();document.getElementById("search-bar").focus();return;}' +
    'if(e.key==="Escape"){var sb=document.getElementById("search-bar");sb.value="";filterHelpers("");sb.blur();return;}' +
    'if(e.key==="j"||e.key==="k"){var cards=Array.from(document.querySelectorAll(".helper-card")).filter(function(c){return c.style.display!=="none"});if(cards.length===0)return;' +
    'var current=-1;for(var i=0;i<cards.length;i++){var r=cards[i].getBoundingClientRect();if(r.top>=0&&r.top<window.innerHeight/2){current=i;break;}}' +
    'var next=e.key==="j"?Math.min(current+1,cards.length-1):Math.max(current-1,0);' +
    'cards[next].scrollIntoView({behavior:"smooth",block:"center"});}' +
    '});' +
    // Message handler
    'window.addEventListener("message",function(e){var m=e.data;' +
    'if(m.type==="tryResult"){var el=document.getElementById("result-"+m.helperName);if(m.error){el.className="try-result error";el.textContent="Error: "+m.error}else{el.className="try-result success";el.textContent=m.result}el.style.display="block"}' +
    'if(m.type==="speakResult"){var a=document.getElementById("audio-"+m.helperName);if(a){a.src="data:audio/mpeg;base64,"+m.audio;a.style.display="block";a.play()}}' +
    'if(m.type==="exampleAudio"){var a=document.getElementById("ex-audio-"+m.exampleId);var btn=document.querySelector("[onclick*=\\"listenExample(\'"+m.exampleId+"\'\\"]");if(btn){btn.classList.remove("loading");btn.textContent="\\u25B6 Listen";}if(a&&m.audio){a.src="data:audio/mpeg;base64,"+m.audio;a.style.display="block";a.play();}else if(btn&&m.error){showToast("Error: "+m.error);}}' +
    'if(m.type==="payloadFill"){var el=document.getElementById("try-"+m.helperName);if(el&&m.values){var inputs=el.querySelectorAll(".try-input");for(var i=0;i<inputs.length&&i<m.values.length;i++){inputs[i].value=m.values[i];}showToast("Filled from payload");}}' +
    '});' +
    '<\/script>';

  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>' + css + '</head><body>' + body.join('') + script + '</body></html>';
}

// ─── Prosody Demo & Red Room Reverser Panel ──────────────────────────────────

let prosodyPanel: vscode.WebviewPanel | undefined;

function showProsodyDemo(context: vscode.ExtensionContext) {
  if (prosodyPanel) {
    prosodyPanel.reveal(vscode.ViewColumn.Beside);
    return;
  }

  prosodyPanel = vscode.window.createWebviewPanel(
    'ivrProsodyDemo',
    '🎛️ SSML Demo — Polly Tag Explorer',
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  );

  prosodyPanel.onDidDispose(() => { prosodyPanel = undefined; }, null, context.subscriptions);

  prosodyPanel.webview.onDidReceiveMessage(
    async (msg: { type: string; ssml: string; format: string; requestId: string }) => {
      if (msg.type === 'synthesize') {
        const cfg = getConfig();
        const pollyClientConfig: ConstructorParameters<typeof PollyClient>[0] = {
          region: cfg.region,
        };
        if (cfg.accessKeyId && cfg.secretAccessKey) {
          pollyClientConfig.credentials = {
            accessKeyId: cfg.accessKeyId,
            secretAccessKey: cfg.secretAccessKey,
          };
        }
        const polly = new PollyClient(pollyClientConfig);

        const isPcm = msg.format === 'pcm';

        // Neural-only voices that don't exist in standard engine
        const NEURAL_ONLY_VOICES = ['Danielle', 'Gregory', 'Ruth', 'Stephen', 'Ivy', 'Kevin', 'Arthur', 'Daniel', 'Vicki', 'Lea', 'Takumi'];
        // Safe fallback voices per language for standard engine
        const STANDARD_FALLBACKS: Record<string, string> = {
          'en-US': 'Joanna', 'en-GB': 'Amy', 'es-US': 'Lupe',
          'de-DE': 'Marlene', 'fr-FR': 'Celine', 'ja-JP': 'Mizuki',
        };

        async function tryPolly(engine: string, voiceId: string): Promise<Buffer> {
          const cmd = new SynthesizeSpeechCommand({
            Text: msg.ssml,
            TextType: 'ssml' as TextType,
            VoiceId: voiceId as VoiceId,
            Engine: engine as Engine,
            OutputFormat: (isPcm ? 'pcm' : 'mp3') as OutputFormat,
            LanguageCode: cfg.languageCode as LanguageCode,
            ...(isPcm ? { SampleRate: '16000' } : {}),
          });
          const response = await polly.send(cmd);
          if (!response.AudioStream) { throw new Error('No audio stream returned'); }
          const chunks: Uint8Array[] = [];
          for await (const chunk of response.AudioStream as AsyncIterable<Uint8Array>) {
            chunks.push(chunk);
          }
          return Buffer.concat(chunks);
        }

        // Strip prosody tags from SSML for engines that don't support them
        function stripProsody(ssml: string): string {
          return ssml.replace(/<\/?prosody[^>]*>/g, '');
        }

        try {
          let buf: Buffer;
          try {
            buf = await tryPolly(cfg.engine, cfg.voiceId);
          } catch (firstErr) {
            const firstMsg = (firstErr as Error).message || '';
            if (firstMsg.toLowerCase().includes('unsupported') || firstMsg.toLowerCase().includes('neural') || firstMsg.toLowerCase().includes('ssml')) {
              console.log('[IVR Prosody] Neural failed, trying standard engine fallback');
              // Pick a standard-compatible voice
              const stdVoice = NEURAL_ONLY_VOICES.includes(cfg.voiceId)
                ? (STANDARD_FALLBACKS[cfg.languageCode] || 'Joanna')
                : cfg.voiceId;
              try {
                buf = await tryPolly('standard', stdVoice);
              } catch {
                // Standard also failed — strip prosody tags and use original engine/voice
                console.log('[IVR Prosody] Standard failed too, stripping prosody tags');
                msg.ssml = stripProsody(msg.ssml);
                buf = await tryPolly(cfg.engine, cfg.voiceId);
              }
            } else {
              throw firstErr;
            }
          }

          const base64 = buf.toString('base64');
          prosodyPanel?.webview.postMessage({
            type: 'audio',
            requestId: msg.requestId,
            format: msg.format,
            data: base64,
          });
        } catch (err) {
          const errMsg = (err as Error).message;
          prosodyPanel?.webview.postMessage({
            type: 'error',
            requestId: msg.requestId,
            message: errMsg,
          });
        }
      }
    },
    undefined,
    context.subscriptions
  );

  const cfg = getConfig();
  prosodyPanel.webview.html = buildProsodyDemoHtml(cfg);
}

function buildProsodyDemoHtml(cfg: IvrConfig): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>Prosody Demo</title>
<style>
  :root {
    --bg: var(--vscode-editor-background, #1e1e1e);
    --fg: var(--vscode-editor-foreground, #d4d4d4);
    --accent: var(--vscode-textLink-foreground, #3794ff);
    --card-bg: var(--vscode-editorWidget-background, #252526);
    --border: var(--vscode-widget-border, #454545);
    --badge-bg: var(--vscode-badge-background, #4d4d4d);
    --badge-fg: var(--vscode-badge-foreground, #fff);
    --green: #4ec9b0;
    --orange: #ce9178;
    --red: #f14c4c;
    --purple: #c586c0;
    --tag: #569cd6;
    --attr: #9cdcfe;
    --val: #ce9178;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: var(--vscode-font-family, system-ui); background: var(--bg); color: var(--fg); padding: 20px; line-height: 1.6; }

  h1 { font-size: 1.5em; margin-bottom: 4px; color: var(--accent); }
  h1 small { font-size: 0.55em; color: var(--fg); opacity: 0.6; display: block; font-weight: normal; }
  h2 { font-size: 1.15em; margin: 24px 0 10px; padding-bottom: 6px; border-bottom: 1px solid var(--border); color: var(--accent); }

  .card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; padding: 16px 20px; margin: 12px 0; }
  .card-desc { opacity: 0.75; font-size: 0.9em; margin-bottom: 12px; }

  .badge { display: inline-block; background: var(--badge-bg); color: var(--badge-fg); padding: 2px 8px; border-radius: 10px; font-size: 0.75em; margin: 2px; }
  .badge-voice { background: rgba(78,201,176,0.15); color: var(--green); }

  label { display: block; font-size: 0.78em; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; opacity: 0.7; margin-bottom: 4px; }

  input[type="text"], select {
    width: 100%; padding: 6px 10px; background: var(--bg); border: 1px solid var(--border);
    border-radius: 6px; color: var(--fg); font-size: 0.9em; outline: none;
  }
  input:focus, select:focus { border-color: var(--accent); }

  .row { display: flex; gap: 12px; margin-bottom: 10px; flex-wrap: wrap; }
  .row > * { flex: 1; min-width: 180px; }

  .slider-group { margin-bottom: 10px; }
  .slider-row { display: flex; align-items: center; gap: 8px; }
  input[type="range"] { flex: 1; -webkit-appearance: none; height: 4px; border-radius: 2px; background: var(--border); outline: none; }
  input[type="range"]::-webkit-slider-thumb { -webkit-appearance: none; width: 14px; height: 14px; border-radius: 50%; background: var(--accent); cursor: pointer; }
  .slider-val { min-width: 50px; text-align: right; font-family: monospace; font-size: 0.85em; color: var(--accent); }

  .code-block {
    background: rgba(0,0,0,0.2); border: 1px solid var(--border); border-radius: 6px;
    padding: 10px 14px; margin: 8px 0; font-family: var(--vscode-editor-fontFamily, monospace);
    font-size: 0.82em; line-height: 1.6; overflow-x: auto; white-space: pre-wrap; word-break: break-word;
    position: relative;
  }
  .tag { color: var(--tag); }
  .attr { color: var(--attr); }
  .val { color: var(--val); }

  .btn {
    display: inline-flex; align-items: center; gap: 5px; padding: 5px 12px;
    border: 1px solid var(--border); border-radius: 6px; font-size: 0.82em; font-weight: 600;
    cursor: pointer; transition: opacity 0.2s; background: var(--accent); color: #fff; border-color: var(--accent);
  }
  .btn:hover { opacity: 0.85; }
  .btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .btn-red { background: var(--red); border-color: var(--red); }
  .btn-ghost { background: transparent; color: var(--fg); border-color: var(--border); }
  .btn svg { width: 13px; height: 13px; fill: currentColor; }

  .btn-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 10px; }

  .wave { display: flex; align-items: center; gap: 2px; height: 20px; margin-left: 8px; }
  .wave .bar { width: 3px; border-radius: 2px; background: var(--accent); opacity: 0.3; }
  .wave.playing .bar { opacity: 0.8; animation: w 0.6s ease-in-out infinite alternate; }
  .wave.playing .bar:nth-child(1) { animation-delay: 0s; }
  .wave.playing .bar:nth-child(2) { animation-delay: 0.1s; }
  .wave.playing .bar:nth-child(3) { animation-delay: 0.2s; }
  .wave.playing .bar:nth-child(4) { animation-delay: 0.15s; }
  .wave.playing .bar:nth-child(5) { animation-delay: 0.05s; }
  @keyframes w { 0% { height: 5px; } 100% { height: 18px; } }
  .wave-red .bar { background: var(--red); }

  .example { background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 12px 14px; margin: 8px 0; }
  .example-title { font-size: 0.82em; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; opacity: 0.6; margin-bottom: 4px; }

  .status { font-size: 0.82em; opacity: 0.6; margin-top: 4px; }

  .nav-link { padding: 4px 10px; border: 1px solid var(--border); border-radius: 6px; font-size: 0.78em; font-weight: 600; color: var(--fg); text-decoration: none; transition: border-color 0.2s, color 0.2s; }
  .nav-link:hover { border-color: var(--accent); color: var(--accent); }

  .toast { position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); background: var(--card-bg); border: 1px solid var(--border); border-radius: 6px; padding: 6px 16px; font-size: 0.85em; opacity: 0; transition: opacity 0.3s; pointer-events: none; z-index: 100; }
  .toast.show { opacity: 1; }

  .ref-table { width: 100%; border-collapse: collapse; font-size: 0.85em; margin: 8px 0; }
  .ref-table th { text-align: left; padding: 5px 8px; background: rgba(255,255,255,0.04); font-weight: 600; font-size: 0.78em; text-transform: uppercase; letter-spacing: 0.5px; }
  .ref-table td { padding: 5px 8px; border-top: 1px solid var(--border); }
  .ref-table code { font-family: monospace; font-size: 0.9em; color: var(--val); background: rgba(255,255,255,0.05); padding: 1px 5px; border-radius: 3px; }
</style>
</head>
<body>

<h1>SSML Demo — Polly Tag Explorer
  <small>Using ${escapeHtml(cfg.voiceId)} (${escapeHtml(cfg.engine)}) via your extension settings</small>
</h1>
<p class="status">Connected to Polly: <strong>${escapeHtml(cfg.region)}</strong> &bull; Voice: <span class="badge badge-voice">${escapeHtml(cfg.voiceId)}</span> &bull; Engine: <span class="badge">${escapeHtml(cfg.engine)}</span></p>

<div class="nav-bar" style="display:flex;flex-wrap:wrap;gap:6px;margin:16px 0">
  <a href="#playground" class="nav-link">Playground</a>
  <a href="#break-section" class="nav-link">Break</a>
  <a href="#say-as-section" class="nav-link">Say-As</a>
  <a href="#phoneme-section" class="nav-link">Phoneme</a>
  <a href="#pitch-section" class="nav-link">Pitch</a>
  <a href="#rate-section" class="nav-link">Rate</a>
  <a href="#volume-section" class="nav-link">Volume</a>
  <a href="#combined-section" class="nav-link">Combined</a>
  <a href="#redroom-section" class="nav-link" style="color:var(--red)">Red Room</a>
  <a href="#ref-section" class="nav-link">Reference</a>
</div>

<!-- ═══ PLAYGROUND ═══ -->
<h2 id="playground">Interactive Playground</h2>
<div class="card">
  <p class="card-desc">Adjust sliders to build SSML, then speak it through Polly using your extension credentials.</p>

  <label>Text</label>
  <input type="text" id="play-text" value="Welcome to the prosody demo. Adjust the controls to hear the difference." />

  <div style="margin-top:12px">
    <div class="slider-group">
      <label>Pitch</label>
      <div class="slider-row">
        <input type="range" id="pitch" min="-50" max="50" value="0" step="1" />
        <span class="slider-val" id="pitch-v">+0%</span>
      </div>
    </div>
    <div class="slider-group">
      <label>Rate</label>
      <div class="slider-row">
        <input type="range" id="rate" min="-70" max="100" value="0" step="1" />
        <span class="slider-val" id="rate-v">+0%</span>
      </div>
    </div>
    <div class="slider-group">
      <label>Volume</label>
      <div class="slider-row">
        <input type="range" id="vol" min="-20" max="15" value="0" step="1" />
        <span class="slider-val" id="vol-v">+0dB</span>
      </div>
    </div>
  </div>

  <div class="code-block" id="pg-ssml"></div>

  <div class="btn-row">
    <button class="btn" id="pg-speak" data-action="speakPlayground"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Speak with Polly</button>
    <button class="btn btn-ghost" data-action="resetPlayground">Reset</button>
    <button class="btn btn-ghost" data-action="copyEl" data-target="pg-ssml">Copy SSML</button>
    <div class="wave" id="pg-wave"><div class="bar" style="height:7px"></div><div class="bar" style="height:12px"></div><div class="bar" style="height:9px"></div><div class="bar" style="height:14px"></div><div class="bar" style="height:10px"></div></div>
  </div>
</div>

<!-- ═══ BREAK ═══ -->
<h2 id="break-section">Break (Pauses)</h2>
<div class="card">
  <p class="card-desc">Insert pauses using strength presets or explicit durations. Essential for natural-sounding IVR prompts.</p>
  <div class="example" data-ssml='<speak>Your account balance is <break strength="strong"/> one hundred and fifty dollars.</speak>'>
    <div class="example-title">Strength: strong <span class="badge">sentence pause</span></div>
    <div class="code-block">Your account balance is <span class="tag">&lt;break</span> <span class="attr">strength</span>=<span class="val">"strong"</span><span class="tag">/&gt;</span> one hundred and fifty dollars.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>Your account balance is <break strength="x-strong"/> one hundred and fifty dollars.</speak>'>
    <div class="example-title">Strength: x-strong <span class="badge">paragraph pause</span></div>
    <div class="code-block">Your account balance is <span class="tag">&lt;break</span> <span class="attr">strength</span>=<span class="val">"x-strong"</span><span class="tag">/&gt;</span> one hundred and fifty dollars.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>Press 1 for sales. <break time="1s"/> Press 2 for support. <break time="1s"/> Press 3 to repeat.</speak>'>
    <div class="example-title">Timed: 1 second <span class="badge">IVR menu</span></div>
    <div class="code-block">Press 1 for sales. <span class="tag">&lt;break</span> <span class="attr">time</span>=<span class="val">"1s"</span><span class="tag">/&gt;</span> Press 2 for support. <span class="tag">&lt;break</span> <span class="attr">time</span>=<span class="val">"1s"</span><span class="tag">/&gt;</span> Press 3 to repeat.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>Please hold. <break time="3s"/> Thank you for waiting.</speak>'>
    <div class="example-title">Timed: 3 seconds <span class="badge">long pause</span></div>
    <div class="code-block">Please hold. <span class="tag">&lt;break</span> <span class="attr">time</span>=<span class="val">"3s"</span><span class="tag">/&gt;</span> Thank you for waiting.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>No pause after this period.<break strength="none"/> See? No pause at all.</speak>'>
    <div class="example-title">Strength: none <span class="badge">remove natural pause</span></div>
    <div class="code-block">No pause after this period.<span class="tag">&lt;break</span> <span class="attr">strength</span>=<span class="val">"none"</span><span class="tag">/&gt;</span> See? No pause at all.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
</div>

<!-- ═══ SAY-AS ═══ -->
<h2 id="say-as-section">Say-As (Interpretation)</h2>
<div class="card">
  <p class="card-desc">Control how Polly interprets numbers, dates, phone numbers, and more. Critical for IVR scripts with dynamic data.</p>
  <div class="example" data-ssml='<speak>Your confirmation number is <say-as interpret-as="characters">ABC123</say-as>.</speak>'>
    <div class="example-title">Spell Out <span class="badge">characters</span></div>
    <div class="code-block">Your confirmation number is <span class="tag">&lt;say-as</span> <span class="attr">interpret-as</span>=<span class="val">"characters"</span><span class="tag">&gt;</span>ABC123<span class="tag">&lt;/say-as&gt;</span>.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>Your balance is <say-as interpret-as="cardinal">1234</say-as> dollars.</speak>'>
    <div class="example-title">Cardinal Number <span class="badge">cardinal</span></div>
    <div class="code-block">Your balance is <span class="tag">&lt;say-as</span> <span class="attr">interpret-as</span>=<span class="val">"cardinal"</span><span class="tag">&gt;</span>1234<span class="tag">&lt;/say-as&gt;</span> dollars.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>You are <say-as interpret-as="ordinal">3</say-as> in the queue.</speak>'>
    <div class="example-title">Ordinal Number <span class="badge">ordinal</span></div>
    <div class="code-block">You are <span class="tag">&lt;say-as</span> <span class="attr">interpret-as</span>=<span class="val">"ordinal"</span><span class="tag">&gt;</span>3<span class="tag">&lt;/say-as&gt;</span> in the queue.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>Your code is <say-as interpret-as="digits">1234</say-as>.</speak>'>
    <div class="example-title">Individual Digits <span class="badge">digits</span></div>
    <div class="code-block">Your code is <span class="tag">&lt;say-as</span> <span class="attr">interpret-as</span>=<span class="val">"digits"</span><span class="tag">&gt;</span>1234<span class="tag">&lt;/say-as&gt;</span>.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>Call us at <say-as interpret-as="telephone">2025551234</say-as>.</speak>'>
    <div class="example-title">Phone Number <span class="badge">telephone</span></div>
    <div class="code-block">Call us at <span class="tag">&lt;say-as</span> <span class="attr">interpret-as</span>=<span class="val">"telephone"</span><span class="tag">&gt;</span>2025551234<span class="tag">&lt;/say-as&gt;</span>.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>Your appointment is <say-as interpret-as="date" format="mdy">01/15/2025</say-as>.</speak>'>
    <div class="example-title">Date (MDY) <span class="badge">date</span></div>
    <div class="code-block">Your appointment is <span class="tag">&lt;say-as</span> <span class="attr">interpret-as</span>=<span class="val">"date"</span> <span class="attr">format</span>=<span class="val">"mdy"</span><span class="tag">&gt;</span>01/15/2025<span class="tag">&lt;/say-as&gt;</span>.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>Your appointment is <say-as interpret-as="date" format="yyyymmdd">????0115</say-as>.</speak>'>
    <div class="example-title">Date with wildcard <span class="badge">no year</span></div>
    <div class="code-block">Your appointment is <span class="tag">&lt;say-as</span> <span class="attr">interpret-as</span>=<span class="val">"date"</span> <span class="attr">format</span>=<span class="val">"yyyymmdd"</span><span class="tag">&gt;</span>????0115<span class="tag">&lt;/say-as&gt;</span>.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>The race time was <say-as interpret-as="time">1&apos;21&quot;</say-as>.</speak>'>
    <div class="example-title">Time / Duration <span class="badge">time</span></div>
    <div class="code-block">The race time was <span class="tag">&lt;say-as</span> <span class="attr">interpret-as</span>=<span class="val">"time"</span><span class="tag">&gt;</span>1'21"<span class="tag">&lt;/say-as&gt;</span>.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>We are located at <say-as interpret-as="address">123 Main Street</say-as>.</speak>'>
    <div class="example-title">Street Address <span class="badge">address</span></div>
    <div class="code-block">We are located at <span class="tag">&lt;say-as</span> <span class="attr">interpret-as</span>=<span class="val">"address"</span><span class="tag">&gt;</span>123 Main Street<span class="tag">&lt;/say-as&gt;</span>.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>You owe <say-as interpret-as="fraction">3+1/2</say-as> hours.</speak>'>
    <div class="example-title">Fraction <span class="badge">fraction</span></div>
    <div class="code-block">You owe <span class="tag">&lt;say-as</span> <span class="attr">interpret-as</span>=<span class="val">"fraction"</span><span class="tag">&gt;</span>3+1/2<span class="tag">&lt;/say-as&gt;</span> hours.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>This call may contain <say-as interpret-as="expletive">bad words</say-as>.</speak>'>
    <div class="example-title">Expletive Bleep <span class="badge">expletive</span></div>
    <div class="code-block">This call may contain <span class="tag">&lt;say-as</span> <span class="attr">interpret-as</span>=<span class="val">"expletive"</span><span class="tag">&gt;</span>bad words<span class="tag">&lt;/say-as&gt;</span>.</div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
</div>

<!-- ═══ PHONEME ═══ -->
<h2 id="phoneme-section">Phoneme (Pronunciation)</h2>
<div class="card">
  <p class="card-desc">Override pronunciation using IPA or X-SAMPA phonetic alphabets. Useful for names, brands, and technical terms Polly mispronounces.</p>
  <div class="example" data-ssml="<speak>You say <phoneme alphabet=&quot;ipa&quot; ph=&quot;p&#x026A;&#x02C8;k&#x0251;&#x02D0;n&quot;>pecan</phoneme>. I say <phoneme alphabet=&quot;ipa&quot; ph=&quot;&#x02C8;pi.k&#x00E6;n&quot;>pecan</phoneme>.</speak>">
    <div class="example-title">IPA — pecan <span class="badge">ipa</span></div>
    <div class="code-block"><span class="tag">&lt;phoneme</span> <span class="attr">alphabet</span>=<span class="val">"ipa"</span> <span class="attr">ph</span>=<span class="val">"..."</span><span class="tag">&gt;</span>pecan<span class="tag">&lt;/phoneme&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml="<speak>The company <phoneme alphabet=&quot;ipa&quot; ph=&quot;&#x02C8;na&#x026A;.ki&quot;>Nike</phoneme> was founded in 1964.</speak>">
    <div class="example-title">IPA — Nike <span class="badge">brand name</span></div>
    <div class="code-block"><span class="tag">&lt;phoneme</span> <span class="attr">alphabet</span>=<span class="val">"ipa"</span> <span class="attr">ph</span>=<span class="val">"nai.ki"</span><span class="tag">&gt;</span>Nike<span class="tag">&lt;/phoneme&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak>Welcome to <sub alias="Acme Corporation">ACME Corp</sub>. Your reference is <say-as interpret-as="characters">XJ9</say-as>.</speak>'>
    <div class="example-title">Sub + Say-As combo <span class="badge">real-world</span></div>
    <div class="code-block"><span class="tag">&lt;sub</span> <span class="attr">alias</span>=<span class="val">"Acme Corporation"</span><span class="tag">&gt;</span>ACME Corp<span class="tag">&lt;/sub&gt;</span> + <span class="tag">&lt;say-as</span> <span class="attr">interpret-as</span>=<span class="val">"characters"</span><span class="tag">&gt;</span>XJ9<span class="tag">&lt;/say-as&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml="<speak>The word <w role=&quot;amazon:VB&quot;>read</w> is present tense. The word <w role=&quot;amazon:VBD&quot;>read</w> is past tense.</speak>">
    <div class="example-title">Word Role — read <span class="badge">w tag</span></div>
    <div class="code-block"><span class="tag">&lt;w</span> <span class="attr">role</span>=<span class="val">"amazon:VB"</span><span class="tag">&gt;</span>read<span class="tag">&lt;/w&gt;</span> vs <span class="tag">&lt;w</span> <span class="attr">role</span>=<span class="val">"amazon:VBD"</span><span class="tag">&gt;</span>read<span class="tag">&lt;/w&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
</div>

<!-- ═══ PITCH EXAMPLES ═══ -->
<h2 id="pitch-section">Pitch Control</h2>
<div class="card">
  <p class="card-desc">Adjust the tonality of speech up or down. Stay within 0.5x to 1.5x for natural results.</p>
  <div class="example" data-ssml='<speak><prosody pitch="+6st">The text will be spoken 6 semitones higher</prosody></speak>'>
    <div class="example-title">Semitones — Higher <span class="badge">+6st</span></div>
    <div class="code-block"><span class="tag">&lt;prosody</span> <span class="attr">pitch</span>=<span class="val">"+6st"</span><span class="tag">&gt;</span>The text will be spoken 6 semitones higher<span class="tag">&lt;/prosody&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak><prosody pitch="-40%">The text will be spoken 40 percent lower</prosody></speak>'>
    <div class="example-title">Percentage — Lower <span class="badge">-40%</span></div>
    <div class="code-block"><span class="tag">&lt;prosody</span> <span class="attr">pitch</span>=<span class="val">"-40%"</span><span class="tag">&gt;</span>The text will be spoken 40 percent lower<span class="tag">&lt;/prosody&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml="<speak><prosody pitch=&quot;x-low&quot;>I am speaking with an x-low constant pitch</prosody></speak>">
    <div class="example-title">Constant — x-low <span class="badge">x-low</span></div>
    <div class="code-block"><span class="tag">&lt;prosody</span> <span class="attr">pitch</span>=<span class="val">"x-low"</span><span class="tag">&gt;</span>I am speaking with an x-low constant pitch<span class="tag">&lt;/prosody&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml="<speak><prosody pitch=&quot;x-high&quot;>I am speaking with an x-high constant pitch</prosody></speak>">
    <div class="example-title">Constant — x-high <span class="badge">x-high</span></div>
    <div class="code-block"><span class="tag">&lt;prosody</span> <span class="attr">pitch</span>=<span class="val">"x-high"</span><span class="tag">&gt;</span>I am speaking with an x-high constant pitch<span class="tag">&lt;/prosody&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
</div>

<!-- ═══ RATE EXAMPLES ═══ -->
<h2 id="rate-section">Rate Control</h2>
<div class="card">
  <p class="card-desc">Control the speed of speech using relative percentages, absolute percentages, or named constants.</p>
  <div class="example" data-ssml='<speak><prosody rate="-30%">This text will be spoken at a rate 30 percent slower</prosody></speak>'>
    <div class="example-title">Relative — Slower <span class="badge">-30%</span></div>
    <div class="code-block"><span class="tag">&lt;prosody</span> <span class="attr">rate</span>=<span class="val">"-30%"</span><span class="tag">&gt;</span>This text will be spoken at a rate 30 percent slower<span class="tag">&lt;/prosody&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak><prosody rate="+70%">This text will be spoken at a rate 70 percent faster</prosody></speak>'>
    <div class="example-title">Relative — Faster <span class="badge">+70%</span></div>
    <div class="code-block"><span class="tag">&lt;prosody</span> <span class="attr">rate</span>=<span class="val">"+70%"</span><span class="tag">&gt;</span>This text will be spoken at a rate 70 percent faster<span class="tag">&lt;/prosody&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak><prosody rate="slow">I speak slowly and with expression, wow!</prosody></speak>'>
    <div class="example-title">Constant — slow <span class="badge">slow</span></div>
    <div class="code-block"><span class="tag">&lt;prosody</span> <span class="attr">rate</span>=<span class="val">"slow"</span><span class="tag">&gt;</span>I speak slowly and with expression, wow!<span class="tag">&lt;/prosody&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak><prosody rate="x-fast">I speak faster and with expression, wow!</prosody></speak>'>
    <div class="example-title">Constant — x-fast <span class="badge">x-fast</span></div>
    <div class="code-block"><span class="tag">&lt;prosody</span> <span class="attr">rate</span>=<span class="val">"x-fast"</span><span class="tag">&gt;</span>I speak faster and with expression, wow!<span class="tag">&lt;/prosody&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
</div>

<!-- ═══ VOLUME EXAMPLES ═══ -->
<h2 id="volume-section">Volume Control</h2>
<div class="card">
  <p class="card-desc">Adjust loudness using decibels, percentages, or named constants.</p>
  <div class="example" data-ssml='<speak>Normal text. <prosody volume="-15dB">This text is 15 decibels lower.</prosody></speak>'>
    <div class="example-title">Decibels — Quieter <span class="badge">-15dB</span></div>
    <div class="code-block">Normal text. <span class="tag">&lt;prosody</span> <span class="attr">volume</span>=<span class="val">"-15dB"</span><span class="tag">&gt;</span>This text is 15 decibels lower.<span class="tag">&lt;/prosody&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak><prosody volume="x-soft">x-soft.</prosody> <prosody volume="soft">soft.</prosody> <prosody volume="medium">medium.</prosody> <prosody volume="loud">loud.</prosody> <prosody volume="x-loud">x-loud.</prosody></speak>'>
    <div class="example-title">All Constants <span class="badge">comparison</span></div>
    <div class="code-block"><span class="tag">&lt;prosody</span> <span class="attr">volume</span>=<span class="val">"x-soft"</span><span class="tag">&gt;</span>x-soft<span class="tag">&lt;/prosody&gt;</span> ... <span class="tag">&lt;prosody</span> <span class="attr">volume</span>=<span class="val">"x-loud"</span><span class="tag">&gt;</span>x-loud<span class="tag">&lt;/prosody&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
</div>

<!-- ═══ COMBINED ═══ -->
<h2 id="combined-section">Combined Attributes</h2>
<div class="card">
  <div class="example" data-ssml='<speak><prosody pitch="-2st" rate="fast" volume="+3dB">This is a combined example with lower pitch, faster rate, and louder volume.</prosody></speak>'>
    <div class="example-title">Pitch + Rate + Volume <span class="badge" style="background:rgba(197,134,192,0.15);color:var(--purple)">combo</span></div>
    <div class="code-block"><span class="tag">&lt;prosody</span> <span class="attr">pitch</span>=<span class="val">"-2st"</span> <span class="attr">rate</span>=<span class="val">"fast"</span> <span class="attr">volume</span>=<span class="val">"+3dB"</span><span class="tag">&gt;</span>This is a combined example<span class="tag">&lt;/prosody&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
  <div class="example" data-ssml='<speak><prosody pitch="+2st" rate="slow" volume="x-soft">This is a whisper effect</prosody></speak>'>
    <div class="example-title">Whisper Effect <span class="badge" style="background:rgba(197,134,192,0.15);color:var(--purple)">creative</span></div>
    <div class="code-block"><span class="tag">&lt;prosody</span> <span class="attr">pitch</span>=<span class="val">"+2st"</span> <span class="attr">rate</span>=<span class="val">"slow"</span> <span class="attr">volume</span>=<span class="val">"x-soft"</span><span class="tag">&gt;</span>This is a whisper effect<span class="tag">&lt;/prosody&gt;</span></div>
    <div class="btn-row"><button class="btn" data-action="speakExample"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Polly</button><button class="btn btn-ghost" data-action="copyExSSML">Copy</button></div>
  </div>
</div>

<!-- ═══ LYNCH REVERSAL ═══ -->
<h2 id="redroom-section" style="color:var(--red)">Red Room Reverser</h2>
<div class="card" style="border-color:rgba(241,76,76,0.3)">
  <p class="card-desc">Recreate the eerie Red Room reversed-speech effect. Actors learned lines phonetically backwards, performed them, then the tape was played in reverse.</p>

  <label>Text to Speak</label>
  <input type="text" id="redroom-text" value="I feel like I know her, but sometimes my arms bend back." />

  <div class="row" style="margin-top:10px">
    <div>
      <label>Reversal Method</label>
      <select id="redroom-method">
        <option value="simple">Simple Reverse — speak normally, reverse audio</option>
        <option value="phonetic" selected>Phonetic Red Room — reverse text, speak, reverse audio</option>
        <option value="reversed-only">Reversed Speech Only — speak reversed text</option>
      </select>
    </div>
    <div>
      <label>Prosody Overlay</label>
      <select id="redroom-prosody">
        <option value="none">None (natural)</option>
        <option value="creepy" selected>Creepy — low pitch, slow</option>
        <option value="whisper">Whisper — soft, high</option>
        <option value="deep">Deep — very low pitch</option>
        <option value="ethereal">Ethereal — high, very slow</option>
      </select>
    </div>
  </div>

  <div class="code-block" id="redroom-ssml"></div>

  <div class="btn-row">
    <button class="btn btn-red" id="redroom-btn" data-action="speakRedRoom"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Red Room Speak</button>
    <button class="btn btn-ghost" data-action="speakRedRoomNormal">Normal (compare)</button>
    <button class="btn btn-ghost" data-action="copyEl" data-target="redroom-ssml">Copy SSML</button>
    <div class="wave wave-red" id="redroom-wave"><div class="bar" style="height:7px"></div><div class="bar" style="height:12px"></div><div class="bar" style="height:9px"></div><div class="bar" style="height:14px"></div><div class="bar" style="height:10px"></div></div>
  </div>

  <h2 style="font-size:1em;border:none;margin:18px 0 8px;color:var(--red)">Preset Scenes</h2>

  <div class="example" data-redroom="I feel like I know her, but sometimes my arms bend back.">
    <div class="example-title">The Red Room <span class="badge" style="background:rgba(241,76,76,0.15);color:var(--red)">Twin Peaks</span></div>
    <div style="opacity:0.85;font-style:italic;margin:4px 0">"I feel like I know her, but sometimes my arms bend back."</div>
    <div class="btn-row"><button class="btn btn-red" data-action="speakRedRoomPreset"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Red Room</button></div>
  </div>
  <div class="example" data-redroom="That gum you like is going to come back in style.">
    <div class="example-title">The Man From Another Place <span class="badge" style="background:rgba(241,76,76,0.15);color:var(--red)">Twin Peaks</span></div>
    <div style="opacity:0.85;font-style:italic;margin:4px 0">"That gum you like is going to come back in style."</div>
    <div class="btn-row"><button class="btn btn-red" data-action="speakRedRoomPreset"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Red Room</button></div>
  </div>
  <div class="example" data-redroom="Where we are from, the birds sing a pretty song, and there is always music in the air.">
    <div class="example-title">The Birds Sing <span class="badge" style="background:rgba(241,76,76,0.15);color:var(--red)">Twin Peaks</span></div>
    <div style="opacity:0.85;font-style:italic;margin:4px 0">"Where we are from, the birds sing a pretty song, and there is always music in the air."</div>
    <div class="btn-row"><button class="btn btn-red" data-action="speakRedRoomPreset"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Red Room</button></div>
  </div>
  <div class="example" data-redroom="Is it future, or is it past?">
    <div class="example-title">Future or Past <span class="badge" style="background:rgba(241,76,76,0.15);color:var(--red)">The Return</span></div>
    <div style="opacity:0.85;font-style:italic;margin:4px 0">"Is it future, or is it past?"</div>
    <div class="btn-row"><button class="btn btn-red" data-action="speakRedRoomPreset"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg> Red Room</button></div>
  </div>
</div>

<!-- ═══ QUICK REFERENCE ═══ -->
<h2 id="ref-section">Complete SSML Reference</h2>
<div class="card">
  <p class="card-desc">All supported SSML tags with engine compatibility. Tags marked with an error icon will cause an API error if used with that engine.</p>
  <table class="ref-table">
    <thead><tr><th>Tag</th><th>Purpose</th><th>Standard</th><th>Neural</th><th>Long-form</th><th>Generative</th></tr></thead>
    <tbody>
      <tr><td><code>&lt;speak&gt;</code></td><td>Root wrapper (required)</td><td>Yes</td><td>Yes</td><td>Yes</td><td>Yes</td></tr>
      <tr><td><code>&lt;break&gt;</code></td><td>Pauses (strength or time)</td><td>Yes</td><td>Yes</td><td>Yes</td><td>Yes*</td></tr>
      <tr><td><code>&lt;p&gt;</code> / <code>&lt;s&gt;</code></td><td>Paragraph / sentence breaks</td><td>Yes</td><td>Yes</td><td>Yes</td><td>Yes</td></tr>
      <tr><td><code>&lt;say-as&gt;</code></td><td>Numbers, dates, phone, spell-out</td><td>Yes</td><td>Partial</td><td>Yes</td><td>Yes</td></tr>
      <tr><td><code>&lt;phoneme&gt;</code></td><td>IPA / X-SAMPA pronunciation</td><td>Yes</td><td>Yes</td><td>Yes</td><td>Partial</td></tr>
      <tr><td><code>&lt;sub&gt;</code></td><td>Substitution / alias</td><td>Yes</td><td>Yes</td><td>Yes</td><td>Yes</td></tr>
      <tr><td><code>&lt;w&gt;</code></td><td>Part of speech (homographs)</td><td>Yes</td><td>Yes</td><td>Yes</td><td>Yes</td></tr>
      <tr><td><code>&lt;lang&gt;</code></td><td>Foreign language pronunciation</td><td>Yes</td><td>Yes</td><td>Yes</td><td>Yes*</td></tr>
      <tr><td><code>&lt;mark&gt;</code></td><td>Named markers (metadata)</td><td>Yes</td><td>Yes</td><td>Yes</td><td>No</td></tr>
      <tr><td><code>&lt;emphasis&gt;</code></td><td>Stress words (volume+rate)</td><td>Yes</td><td>No</td><td>No</td><td>No</td></tr>
    </tbody>
  </table>

  <h2 style="font-size:1em;border:none;margin:18px 0 8px">Prosody Attributes</h2>
  <table class="ref-table">
    <thead><tr><th>Attribute</th><th>Values</th><th>Example</th><th>Engine Support</th></tr></thead>
    <tbody>
      <tr><td rowspan="3"><strong>pitch</strong></td><td>Semitones</td><td><code>+6st</code> / <code>-3st</code></td><td rowspan="3">Standard only</td></tr>
      <tr><td>Percentage</td><td><code>+20%</code> / <code>-40%</code></td></tr>
      <tr><td>Constants</td><td><code>x-low</code> ... <code>x-high</code></td></tr>
      <tr><td rowspan="2"><strong>rate</strong></td><td>Relative %</td><td><code>+70%</code> / <code>-30%</code></td><td rowspan="2">All engines</td></tr>
      <tr><td>Constants</td><td><code>x-slow</code> ... <code>x-fast</code></td></tr>
      <tr><td rowspan="2"><strong>volume</strong></td><td>Decibels</td><td><code>+10dB</code> / <code>-15dB</code></td><td rowspan="2">All engines</td></tr>
      <tr><td>Constants</td><td><code>silent</code> ... <code>x-loud</code></td></tr>
    </tbody>
  </table>

  <h2 style="font-size:1em;border:none;margin:18px 0 8px">Say-As Types</h2>
  <table class="ref-table">
    <thead><tr><th>interpret-as</th><th>Description</th><th>Example Input</th><th>Spoken As</th></tr></thead>
    <tbody>
      <tr><td><code>characters</code></td><td>Spell each letter</td><td>ABC</td><td>"A-B-C"</td></tr>
      <tr><td><code>cardinal</code></td><td>Cardinal number</td><td>1234</td><td>"one thousand two hundred thirty-four"</td></tr>
      <tr><td><code>ordinal</code></td><td>Ordinal number</td><td>3</td><td>"third"</td></tr>
      <tr><td><code>digits</code></td><td>Each digit</td><td>1234</td><td>"one-two-three-four"</td></tr>
      <tr><td><code>telephone</code></td><td>Phone number</td><td>2025551234</td><td>"two-oh-two, five-five-five..."</td></tr>
      <tr><td><code>date</code></td><td>Date (with format attr)</td><td>01/15/2025</td><td>"January fifteenth, twenty twenty-five"</td></tr>
      <tr><td><code>time</code></td><td>Duration</td><td>1'21"</td><td>"one minute, twenty-one seconds"</td></tr>
      <tr><td><code>address</code></td><td>Street address</td><td>123 Main St</td><td>spoken as address</td></tr>
      <tr><td><code>fraction</code></td><td>Fraction (use + for mixed)</td><td>3+1/2</td><td>"three and a half"</td></tr>
      <tr><td><code>expletive</code></td><td>Beep/bleep</td><td>word</td><td>[bleep]</td></tr>
      <tr><td><code>unit</code></td><td>Measurement</td><td>1/2inch</td><td>"half inch"</td></tr>
    </tbody>
  </table>

  <h2 style="font-size:1em;border:none;margin:18px 0 8px">Amazon-Proprietary Tags</h2>
  <table class="ref-table">
    <thead><tr><th>Tag</th><th>Purpose</th><th>Engine</th></tr></thead>
    <tbody>
      <tr><td><code>&lt;amazon:domain name="news"&gt;</code></td><td>Newscaster speaking style</td><td>Select neural voices only</td></tr>
      <tr><td><code>&lt;amazon:effect name="drc"&gt;</code></td><td>Dynamic range compression</td><td>Standard + Neural + Long-form</td></tr>
      <tr><td><code>&lt;amazon:effect phonation="soft"&gt;</code></td><td>Soft speaking voice</td><td>Standard only</td></tr>
      <tr><td><code>&lt;amazon:effect vocal-tract-length&gt;</code></td><td>Timbre control</td><td>Standard only</td></tr>
      <tr><td><code>&lt;amazon:effect name="whispered"&gt;</code></td><td>Whispered speech</td><td>Standard only</td></tr>
      <tr><td><code>&lt;amazon:auto-breaths&gt;</code></td><td>Breathing sounds</td><td>Standard only</td></tr>
      <tr><td><code>&lt;prosody amazon:max-duration&gt;</code></td><td>Fit speech into time limit</td><td>Standard only</td></tr>
    </tbody>
  </table>

  <h2 style="font-size:1em;border:none;margin:18px 0 8px">Gotchas</h2>
  <div style="font-size:0.85em;opacity:0.85;line-height:1.8">
    * <code>&lt;break time&gt;</code> is only partial for Generative; use <code>strength</code> instead.<br/>
    * <code>&lt;lang&gt;</code> with Generative can only wrap full sentences, not individual words.<br/>
    * <code>&lt;prosody&gt;</code> with Generative can only wrap full sentences.<br/>
    * <code>&lt;say-as interpret-as="characters"&gt;</code> with Neural falls back to Standard voice (still billed as Neural).<br/>
    * Using an unsupported tag causes an API error — it is NOT silently ignored.<br/>
    * <code>&lt;prosody pitch&gt;</code> is Standard only — Neural, Long-form, and Generative ignore or error on it.
  </div>
</div>

<div class="toast" id="toast"></div>

<script>
  const vscode = acquireVsCodeApi();
  let audioCtx = null;
  let currentSource = null;
  let currentAudioEl = null;
  const pending = {};

  function getAudioCtx() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    return audioCtx;
  }

  // ─── Message from extension ───
  window.addEventListener('message', e => {
    const msg = e.data;
    if (!msg.requestId || !pending[msg.requestId]) return;
    const { resolve, reject } = pending[msg.requestId];
    delete pending[msg.requestId];
    if (msg.type === 'error') reject(new Error(msg.message));
    else resolve(msg);
  });

  function synthesize(ssml, format) {
    return new Promise((resolve, reject) => {
      const id = Math.random().toString(36).slice(2);
      pending[id] = { resolve, reject };
      vscode.postMessage({ type: 'synthesize', ssml, format, requestId: id });
    });
  }

  function showToast(t) {
    const el = document.getElementById('toast');
    el.textContent = t;
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 2000);
  }

  function esc(s) { return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

  function stopAll() {
    if (currentSource) { try { currentSource.stop(); } catch(e){} currentSource = null; }
    if (currentAudioEl) { currentAudioEl.pause(); currentAudioEl = null; }
    document.querySelectorAll('.wave').forEach(w => w.classList.remove('playing'));
  }

  function copyEl(id) {
    navigator.clipboard.writeText(document.getElementById(id).textContent).then(() => showToast('SSML copied!'));
  }

  // ─── Play MP3 base64 ───
  function playMp3(base64, wave) {
    stopAll();
    const audio = new Audio('data:audio/mpeg;base64,' + base64);
    currentAudioEl = audio;
    audio.onplay = () => { if (wave) wave.classList.add('playing'); };
    audio.onended = () => { if (wave) wave.classList.remove('playing'); currentAudioEl = null; };
    audio.play();
  }

  // ─── Play reversed PCM ───
  function playReversedPcm(base64, wave) {
    stopAll();
    const ctx = getAudioCtx();
    const raw = atob(base64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const pcm = new Int16Array(bytes.buffer);
    const floats = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) floats[i] = pcm[i] / 32768;

    const buf = ctx.createBuffer(1, floats.length, 16000);
    buf.getChannelData(0).set(floats);

    // Reverse
    const rev = ctx.createBuffer(1, buf.length, buf.sampleRate);
    const src = buf.getChannelData(0);
    const dst = rev.getChannelData(0);
    for (let i = 0; i < src.length; i++) dst[i] = src[src.length - 1 - i];

    const source = ctx.createBufferSource();
    source.buffer = rev;
    source.connect(ctx.destination);
    currentSource = source;
    if (wave) wave.classList.add('playing');
    source.onended = () => { if (wave) wave.classList.remove('playing'); currentSource = null; };
    source.start(0);
  }

  function btnLoading(btn) { btn.disabled = true; btn.dataset.origHtml = btn.innerHTML; btn.innerHTML = '⏳ Loading...'; }
  function btnDone(btn) { btn.disabled = false; btn.innerHTML = btn.dataset.origHtml || btn.innerHTML; }

  // ─── Playground ───
  const pSlider = document.getElementById('pitch');
  const rSlider = document.getElementById('rate');
  const vSlider = document.getElementById('vol');

  function getPlaygroundSSML() {
    const p = +pSlider.value, r = +rSlider.value, v = +vSlider.value;
    const text = document.getElementById('play-text').value || 'Hello.';
    const attrs = [];
    if (p !== 0) attrs.push('pitch="' + (p>=0?'+':'') + p + '%"');
    if (r !== 0) attrs.push('rate="' + (r>=0?'+':'') + r + '%"');
    if (v !== 0) attrs.push('volume="' + (v>=0?'+':'') + v + 'dB"');
    if (!attrs.length) return '<speak>' + text + '</speak>';
    return '<speak><prosody ' + attrs.join(' ') + '>' + text + '</prosody></speak>';
  }

  function updatePg() {
    document.getElementById('pitch-v').textContent = (+pSlider.value>=0?'+':'') + pSlider.value + '%';
    document.getElementById('rate-v').textContent = (+rSlider.value>=0?'+':'') + rSlider.value + '%';
    document.getElementById('vol-v').textContent = (+vSlider.value>=0?'+':'') + vSlider.value + 'dB';
    const ssml = getPlaygroundSSML();
    document.getElementById('pg-ssml').innerHTML = '<span class="tag">&lt;speak&gt;</span>' + esc(ssml.replace(/<[/]?speak>/g, '')) + '<span class="tag">&lt;/speak&gt;</span>';
  }

  pSlider.addEventListener('input', updatePg);
  rSlider.addEventListener('input', updatePg);
  vSlider.addEventListener('input', updatePg);
  document.getElementById('play-text').addEventListener('input', updatePg);
  updatePg();

  async function speakPlayground() {
    const btn = document.getElementById('pg-speak');
    btnLoading(btn);
    try {
      const res = await synthesize(getPlaygroundSSML(), 'mp3');
      playMp3(res.data, document.getElementById('pg-wave'));
    } catch(e) { showToast('Error: ' + e.message); }
    btnDone(btn);
  }

  function resetPlayground() {
    pSlider.value = 0; rSlider.value = 0; vSlider.value = 0;
    document.getElementById('play-text').value = 'Welcome to the prosody demo. Adjust the controls to hear the difference.';
    updatePg(); stopAll();
  }

  // ─── Examples ───
  async function speakExample(btn) {
    const ssml = btn.closest('.example').getAttribute('data-ssml');
    btnLoading(btn);
    try {
      const res = await synthesize(ssml, 'mp3');
      playMp3(res.data, null);
    } catch(e) { showToast('Error: ' + e.message); }
    btnDone(btn);
  }

  function copyExSSML(btn) {
    var ssml = btn.closest('.example').getAttribute('data-ssml');
    var inner = ssml.replace(/^<speak>/, '').replace(/<[/]speak>$/, '');
    navigator.clipboard.writeText(inner).then(function() { showToast('Copied: ' + inner); });
  }

  // ─── Red Room ───
  function reverseText(t) { return t.split('').reverse().join(''); }

  function getRedRoomProsody(text) {
    const p = document.getElementById('redroom-prosody').value;
    switch(p) {
      case 'creepy':   return '<prosody pitch="-3st" rate="slow">' + text + '</prosody>';
      case 'whisper':  return '<prosody pitch="+2st" rate="slow" volume="x-soft">' + text + '</prosody>';
      case 'deep':     return '<prosody pitch="-6st" rate="medium">' + text + '</prosody>';
      case 'ethereal': return '<prosody pitch="+4st" rate="x-slow">' + text + '</prosody>';
      default: return text;
    }
  }

  function getRedRoomSSML() {
    const text = document.getElementById('redroom-text').value || 'Hello from the Red Room.';
    const method = document.getElementById('redroom-method').value;
    const inner = (method === 'phonetic' || method === 'reversed-only') ? getRedRoomProsody(reverseText(text)) : getRedRoomProsody(text);
    return '<speak>' + inner + '</speak>';
  }

  function updateRedRoom() {
    const ssml = getRedRoomSSML();
    document.getElementById('redroom-ssml').innerHTML = '<span class="tag">&lt;speak&gt;</span>' + esc(ssml.replace(/<[/]?speak>/g,'')) + '<span class="tag">&lt;/speak&gt;</span>';
  }

  document.getElementById('redroom-text').addEventListener('input', updateRedRoom);
  document.getElementById('redroom-method').addEventListener('change', updateRedRoom);
  document.getElementById('redroom-prosody').addEventListener('change', updateRedRoom);
  updateRedRoom();

  async function speakRedRoom() {
    const method = document.getElementById('redroom-method').value;
    const shouldReverse = (method === 'simple' || method === 'phonetic');
    const btn = document.getElementById('redroom-btn');
    const wave = document.getElementById('redroom-wave');
    btnLoading(btn);
    try {
      const res = await synthesize(getRedRoomSSML(), shouldReverse ? 'pcm' : 'mp3');
      if (shouldReverse) playReversedPcm(res.data, wave);
      else playMp3(res.data, wave);
    } catch(e) { showToast('Error: ' + e.message); }
    btnDone(btn);
  }

  async function speakRedRoomNormal() {
    const text = document.getElementById('redroom-text').value || 'Hello from the Red Room.';
    const ssml = '<speak>' + text + '</speak>';
    try {
      const res = await synthesize(ssml, 'mp3');
      playMp3(res.data, null);
    } catch(e) { showToast('Error: ' + e.message); }
  }

  async function speakRedRoomPreset(btn) {
    const text = btn.closest('.example').getAttribute('data-redroom');
    document.getElementById('redroom-text').value = text;
    updateRedRoom();
    const method = document.getElementById('redroom-method').value;
    const shouldReverse = (method === 'simple' || method === 'phonetic');
    const wave = document.getElementById('redroom-wave');
    btnLoading(btn);
    try {
      const res = await synthesize(getRedRoomSSML(), shouldReverse ? 'pcm' : 'mp3');
      if (shouldReverse) playReversedPcm(res.data, wave);
      else playMp3(res.data, wave);
    } catch(e) { showToast('Error: ' + e.message); }
    btnDone(btn);
  }

  // Event delegation — VS Code webview CSP blocks inline onclick handlers
  document.body.addEventListener('click', function(e) {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    switch(btn.dataset.action) {
      case 'speakPlayground': speakPlayground(); break;
      case 'resetPlayground': resetPlayground(); break;
      case 'copyEl': copyEl(btn.dataset.target); break;
      case 'speakExample': speakExample(btn); break;
      case 'copyExSSML': copyExSSML(btn); break;
      case 'speakRedRoom': speakRedRoom(); break;
      case 'speakRedRoomNormal': speakRedRoomNormal(); break;
      case 'speakRedRoomPreset': speakRedRoomPreset(btn); break;
    }
  });
</script>

</body>
</html>`;
}
