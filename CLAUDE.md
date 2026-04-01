# IVR Preview — VS Code Extension

## What This Is
A VS Code extension that renders Handlebars (.hbs) IVR/Autocall scripts and previews them via Amazon Polly TTS. Single-file TypeScript extension (`src/extension.ts`) with multiple webview panels.

## Build & Run
```bash
npm install
npm run compile        # esbuild bundle → out/extension.js
npm run watch          # esbuild in watch mode
```
Press **F5** in VS Code to launch Extension Development Host.

### Package for distribution
```bash
npm run package        # vsce package → .vsix file
```

### Run tests
```bash
npm test               # mocha + ts-node
```

## Architecture
- **Single source file**: `src/extension.ts` — all commands, webview panels, Polly integration, and Handlebars rendering
- **Bundled with esbuild**: `src/extension.ts` → `out/extension.js` (CJS, node platform, vscode external)
- **Webview panels**: Audio preview, SSML Reference, Prosody Demo/Red Room Reverser, Helper Docs — all built as inline HTML strings in extension.ts
- **Dependencies**: `@aws-sdk/client-polly`, `handlebars`

## Key Patterns
- Webview HTML is constructed via template literal strings in TypeScript — **esbuild can mangle regex `/` inside template literals**, so avoid bare regex in templates
- Webview CSP blocks inline `onclick` handlers — use `addEventListener` via `<script>` blocks instead
- Helpers and payload are hot-reloaded on every preview (no extension restart needed)
- SSML auto-detected when rendered output starts with `<speak>`
- Engine fallback: neural → standard → strip prosody tags

## Configuration
All settings under `ivrPreview.*` namespace in VS Code settings. Key ones:
- `ivrPreview.payloadFile` — JSON payload path (default: `./ivr-payload.json`)
- `ivrPreview.helpersFile` — Helper JS file path(s), string or array
- `ivrPreview.aws.*` — region, voiceId, engine, languageCode, credentials

## Commands
| Command ID | Keybinding |
|---|---|
| `ivrPreview.previewDocument` | Ctrl+Shift+Space |
| `ivrPreview.previewSelection` | Ctrl+Shift+Enter |
| `ivrPreview.showRendered` | Ctrl+Shift+R |
| `ivrPreview.pickVoice` | — |
| `ivrPreview.reloadPayload` | — |
| `ivrPreview.ssmlReference` | — |
| `ivrPreview.prosodyDemo` | — |
| `ivrPreview.helperDocs` | — |
