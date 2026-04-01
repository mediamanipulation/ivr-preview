<div align="center">

<img src="images/icon.png" width="128" height="128" alt="IVR Preview icon" />

# IVR Preview

### Handlebars + Amazon Polly for VS Code

**Write IVR scripts. Hear them instantly. Ship with confidence.**

[![VS Code](https://img.shields.io/badge/VS_Code-^1.80.0-007ACC?logo=visualstudiocode&logoColor=white)](https://code.visualstudio.com/)
[![Polly](https://img.shields.io/badge/Amazon_Polly-Neural_TTS-FF9900?logo=amazonaws&logoColor=white)](https://aws.amazon.com/polly/)
[![Handlebars](https://img.shields.io/badge/Handlebars-Templates-f0772b?logo=handlebarsdotjs&logoColor=white)](https://handlebarsjs.com/)
[![License](https://img.shields.io/badge/license-MIT-green)](#)

---

**Sound WYSIWYG for IVR/Autocall scripts.**<br/>
Render Handlebars templates with live JSON data and hear them through Amazon Polly — without leaving your editor.

[Getting Started](#-getting-started) · [Features](#-features) · [Helpers](#-built-in-helpers) · [SSML Reference](#-ssml-support) · [Settings](#%EF%B8%8F-all-settings)

</div>

---

## How It Works

```
  ┌─────────────┐     ┌──────────────┐     ┌──────────────┐     ┌─────────────┐
  │  .hbs file   │     │  Handlebars   │     │ Amazon Polly │     │  VS Code    │
  │              │────▶│  + Payload    │────▶│  Neural TTS  │────▶│  Audio      │
  │  Your script │     │  + Helpers    │     │  Synthesis   │     │  Panel      │
  └─────────────┘     └──────────────┘     └──────────────┘     └─────────────┘
                             │
                      ┌──────┴──────┐
                      │ ivr-payload │
                      │    .json    │
                      └─────────────┘
```

> Press **`Ctrl+Shift+Space`** and your script plays. That's it.

---

## ✨ Features

<table>
<tr>
<td width="50%">

### 🔊 Live Audio Preview
Hear your full document or just a highlighted selection rendered through Polly's neural voices — no browser, no Postman, no deploy.

### 🎙️ 16 Neural Voices
Switch between US English, British English, and Spanish voices instantly from the status bar.

### 📄 Rendered Script View
See exactly what text gets sent to Polly after Handlebars rendering — without synthesizing audio.

</td>
<td width="50%">

### ⚡ Hot-Reload Everything
Helpers and payload data reload on every preview. Edit → Save → Listen. No restart.

### 📖 SSML Reference Panel
Built-in interactive documentation with every Polly SSML tag, examples, and copy buttons.

### 🎛️ SSML Tag Explorer

Interactive SSML playground covering every Polly tag: Break, Say-As, Phoneme, Prosody (pitch/rate/volume), plus a Red Room Reverser with preset Twin Peaks quotes.

### 📚 Auto-Generated Helper Docs
OpenAPI-style documentation panel auto-generated from your helper files. Includes parameter tables, "Try It" with live execution, "Run & Speak" with Polly playback, and multi-file support.

### 🎛️ Playback Controls
Speed up or slow down audio from 0.25x to 2.0x directly in the preview panel.

</td>
</tr>
</table>

---

## 🚀 Getting Started

### 1. Install & Build

```bash
git clone https://github.com/mediamanipulation/ivr-preview.git
cd ivr-preview
npm install
npm run compile
```

Press **`F5`** in VS Code to launch the Extension Development Host — or package with `vsce package`.

### 2. Configure Your Workspace

Add to your project's `.vscode/settings.json`:

```jsonc
{
  "ivrPreview.payloadFile": "./ivr-payload.json",
  "ivrPreview.helpersFile": "./ivr-helpers.js",
  "ivrPreview.aws.region": "us-east-1",
  "ivrPreview.aws.voiceId": "Matthew",
  "ivrPreview.aws.engine": "neural"
}
```

### 3. AWS Credentials

The extension uses the standard AWS credential chain — if you have the AWS CLI configured, you're already set:

```bash
aws configure                         # interactive setup → ~/.aws/credentials
```

<details>
<summary><strong>Other credential methods</strong></summary>

```bash
# Environment variables
export AWS_ACCESS_KEY_ID=AKIA...
export AWS_SECRET_ACCESS_KEY=...
```

Or set directly in VS Code settings:
- `ivrPreview.aws.accessKeyId`
- `ivrPreview.aws.secretAccessKey`

</details>

### 4. Write & Preview

```handlebars
<speak>
  Hello, {{callerName}}.
  <break time="300ms"/>

  Your balance is {{{speakCurrency balance}}}, due on {{dueDate}}.
  <break time="300ms"/>

  Call us at {{{speakPhone callbackNumber}}}.
</speak>
```

Hit **`Ctrl+Shift+Space`** — done.

---

## ⌨️ Keyboard Shortcuts

| Action | Windows / Linux | Mac |
|:---|:---:|:---:|
| **Play Full Document** | `Ctrl+Shift+Space` | `Cmd+Shift+Space` |
| **Play Selection** | `Ctrl+Shift+Enter` | `Cmd+Shift+Enter` |
| **Show Rendered Script** | `Ctrl+Shift+R` | `Cmd+Shift+R` |

> Also available via **Command Palette** (`Ctrl+Shift+P` → "IVR Preview") and **right-click context menu**.

### Additional Commands

| Action | Command Palette |
|:---|:---|
| **SSML Demo — Polly Tag Explorer** | `IVR Preview: SSML Demo — Polly Tag Explorer` |
| **Helper Documentation** | `IVR Preview: Helper Documentation` |
| **SSML Reference** | `IVR Preview: SSML Reference` |
| **Change Voice** | `IVR Preview: Change Voice` |
| **Reload Payload & Helpers** | `IVR Preview: Reload Payload & Helpers` |

---

## 🧩 Built-in Helpers

The bundled `ivr-helpers.js` gives you these out of the box:

| Helper | Usage | What It Does |
|:---|:---|:---|
| **`speakCurrency`** | `{{{speakCurrency balance}}}` | "two hundred forty-seven dollars and fifty cents" |
| **`speakDate`** | `{{{speakDate dueDate}}}` | Natural date pronunciation |
| **`spellDigits`** | `{{{spellDigits accountNumber}}}` | Spells digit by digit — "4, 5, 2, 1" |
| **`speakPhone`** | `{{{speakPhone callbackNumber}}}` | Natural phone number speech |
| **`pause`** | `{{{pause 500}}}` | Inserts a `<break>` pause |
| **`ifEq`** / **`ifNe`** / **`ifGt`** | `{{#ifGt missedPayments 0}}...{{/ifGt}}` | Conditional blocks |
| **`upper`** / **`lower`** / **`trim`** | `{{upper agentName}}` | String transforms |
| **`ordinal`** | `{{ordinal position}}` | "1st", "2nd", "3rd" |
| **`pick`** | `{{pick isPremium "member" "customer"}}` | Ternary-style value toggle |

> [!IMPORTANT]
> Helpers that return SSML tags **must** use triple braces `{{{ }}}` so Handlebars doesn't escape the angle brackets.

---

## ✏️ Custom Helpers

Helpers are **hot-reloaded on every preview** — edit, save, preview. String returns are auto-wrapped in `SafeString` so SSML tags pass through cleanly.

### Self-Documenting Format

Use structured JSDoc tags so the **Helper Documentation** panel can auto-generate OpenAPI-style docs with parameter tables, examples, and "Try It" sections:

```js
module.exports = {
  /**
   * Render a dollar amount with Polly-friendly spoken formatting.
   *
   * @category SSML
   * @param {number} amount - The dollar amount to speak
   * @returns {string} SSML markup with spoken dollar/cent values
   * @example {{speakCurrency 247.50}}
   * @output <say-as interpret-as="cardinal">247</say-as> dollars and <say-as interpret-as="cardinal">50</say-as> cents
   */
  speakCurrency(amount) {
    const num = parseFloat(amount);
    if (isNaN(num)) return amount;
    const dollars = Math.floor(num);
    const cents = Math.round((num - dollars) * 100);
    if (cents > 0) {
      return `<say-as interpret-as="cardinal">${dollars}</say-as> dollars and ` +
             `<say-as interpret-as="cardinal">${cents}</say-as> cents`;
    }
    return `<say-as interpret-as="cardinal">${dollars}</say-as> dollars`;
  },
};
```

#### Supported Tags

| Tag | Purpose | Example |
|:---|:---|:---|
| `@category` | Groups helpers into tabs | `@category SSML` |
| `@param {type} name` | Parameter with type and description | `@param {number} amount - The dollar amount` |
| `@returns {type}` | Return type and description | `@returns {string} SSML markup` |
| `@example` | Usage example (Handlebars syntax) | `@example {{speakCurrency 247.50}}` |
| `@output` | Expected output (paired with `@example`) | `@output 247 dollars and 50 cents` |

Multiple `@example` / `@output` pairs are supported per helper.

### Multiple Helper Files

Load helpers from one or more files:

```jsonc
{
  // Single file
  "ivrPreview.helpersFile": "./ivr-helpers.js",

  // Multiple files
  "ivrPreview.helpersFile": [
    "./ivr-helpers.js",
    "./custom-helpers.js",
    "./lib/formatting-helpers.js"
  ]
}
```

You can also add files on-the-fly from the **Helper Documentation** panel using the **"+ Add File"** button, or remove loaded files with the **x** on each file chip.

If no helpers file is configured, a file picker opens automatically.

### Export Patterns

<details>
<summary><strong>Pattern A — Export object (recommended)</strong></summary>

```js
module.exports = {
  speakCurrency(amount) { /* ... */ },
  pause(ms) { /* ... */ },
};
```

</details>

<details>
<summary><strong>Pattern B — Register with Handlebars instance</strong></summary>

```js
module.exports = (Handlebars) => {
  Handlebars.registerHelper('speakCurrency', (amount) => { /* ... */ });
};
```

</details>

<details>
<summary><strong>Wrapping existing helpers</strong></summary>

If your helpers are wired into a larger app, create a thin wrapper:

```js
const { speakCurrency, speakDate } = require('./lib/ivr/helpers');
const { formatAccount } = require('./lib/formatting');

module.exports = { speakCurrency, speakDate, formatAccount };
```

</details>

> [!TIP]
> The helpers file is hot-reloaded on every preview — no extension restart needed. You can iterate on helpers and hear the result immediately.

---

## 📦 JSON Payload

Standard JSON — every key becomes a Handlebars variable:

```json
{
  "callerName": "Sarah",
  "accountNumber": "4521",
  "balance": "247.50",
  "dueDate": "March 15th",
  "callbackNumber": "1-800-555-0199",
  "isOverdue": false,
  "isPremiumMember": true,
  "missedPayments": 0
}
```

Use in templates as `{{callerName}}`, `{{{speakCurrency balance}}}`, etc.

---

## 🎛️ SSML Demo — Polly Tag Explorer

Run **`IVR Preview: SSML Demo — Polly Tag Explorer`** from the Command Palette to open an interactive panel with:

- **Playground** — Sliders for pitch, rate, and volume that generate Polly-ready SSML in real time. Click "Speak with Polly" to hear the result using your configured voice and credentials.
- **Break (Pauses)** — Strength presets and explicit durations with live Polly playback.
- **Say-As (Interpretation)** — Cardinal, ordinal, digits, telephone, date, and other interpret-as types with examples.
- **Phoneme** — IPA and X-SAMPA pronunciation examples with play buttons.
- **Prosody Examples** — Pitch (semitones, percentage, constants), rate (relative, absolute, constants), and volume (decibels, constants) with individual "Polly" play buttons.
- **Combined Examples** — Whisper effects, announcement tones, and other creative combinations.
- **Red Room Reverser** — Recreate the eerie reversed-speech effect:
  - **Simple Reverse** — Polly speaks normally, audio is reversed
  - **Phonetic Red Room** — Text is reversed, Polly speaks it, audio is flipped back (closest to the real technique)
  - **Reversed Speech Only** — Polly speaks the reversed text as-is
  - Prosody overlays: Creepy, Whisper, Deep, Ethereal
  - Preset Twin Peaks quotes ready to play
- **Quick Reference** — All prosody value formats in one table.
- **Navigation bar** — Jump links to each section for quick access.

---

## 📚 Helper Documentation

Run **`IVR Preview: Helper Documentation`** from the Command Palette to generate an OpenAPI-style docs panel from your helper files:

- **Search** — Instant filter by helper name
- **Category Tabs** — Auto-grouped by `@category` tags (SSML, Conditional, Utility)
- **Parameter Tables** — Name, type, required/optional, description
- **Example Pairs** — Input and expected output side by side, click to copy
- **Try It** — Enter values and click "Run" to execute the helper live
- **Run & Speak** — Execute the helper and send the SSML output to Polly for playback
- **Copy Usage** — Copy the Handlebars syntax (`{{speakPhone phone}}`)
- **Copy Raw SSML** — Copy the raw SSML output template
- **Multi-file Support** — Load multiple helper files, add/remove on the fly
- **Auto-refresh** — Panel updates when you save changes to helper files
- **Source File Badges** — See which file each helper comes from

See [Custom Helpers](#%EF%B8%8F-custom-helpers) for the self-documenting JSDoc format.

---

## 📖 SSML Support

When rendered output starts with `<speak>`, IVR Preview automatically sends it as SSML. The preview panel shows an **SSML** badge to confirm.

### SSML Tag Availability by Engine

| Tag | Purpose | Neural | Long-form | Generative |
| :--- | :--- | :---: | :---: | :---: |
| `<break>` | Pause (up to 10s) | :white_check_mark: | :white_check_mark: | :white_check_mark: |
| `<lang>` | Language switch | :white_check_mark: | :white_check_mark: | :white_check_mark: |
| `<mark>` | Custom position bookmark | :white_check_mark: | :white_check_mark: | :warning: Partial |
| `<p>` / `<s>` | Paragraph / sentence breaks | :white_check_mark: | :white_check_mark: | :white_check_mark: |
| `<phoneme>` | IPA / X-SAMPA pronunciation | :white_check_mark: | :white_check_mark: | :warning: Partial |
| `<prosody>` | Volume, rate, pitch control | :warning: **Rate only** | :warning: Partial | :warning: Partial |
| `<say-as>` | Pronunciation control | :warning: Partial | :white_check_mark: | :white_check_mark: |
| `<speak>` | SSML root element | :white_check_mark: | :white_check_mark: | :white_check_mark: |
| `<sub>` | Spoken substitution | :white_check_mark: | :white_check_mark: | :white_check_mark: |
| `<w>` | Word role (verb/noun) | :white_check_mark: | :white_check_mark: | :white_check_mark: |

#### What you CAN do

- **Pauses, structure, and pacing** — `<break>`, `<p>`, `<s>` work everywhere across all engines
- **Pronunciation control** — `<phoneme>`, `<sub>`, `<w>`, and `<lang>` are fully supported on neural and long-form
- **Speech rate** — `<prosody rate="slow">` works on neural (the default engine)
- **Full `<say-as>` support** — all interpret types (cardinal, telephone, date, etc.) on long-form and generative
- **SSML auto-detection** — IVR Preview automatically detects `<speak>` tags and sets the correct text type

#### What you CAN'T do

- **No pitch or volume on neural** — `<prosody pitch>` and `<prosody volume>` are ignored; only `rate` is supported
- **No `<emphasis>`** — not available on any engine (neural, long-form, or generative)
- **No `<amazon:effect>`** — whispered speech, DRC, vocal-tract-length, and soft phonation are **not available** on neural or generative (DRC works on standard only)
- **No `<amazon:auto-breaths>`** — breathing effects not available on any current engine
- **No `<amazon:domain name="news">`** — newscaster style is limited to select neural voices only
- **No `<prosody amazon:max-duration>`** — max-duration constraint is not available on any engine

> [!WARNING]
> Using unsupported SSML tags will cause an error — Polly does not silently ignore them. The extension's engine fallback logic will attempt to retry with a simpler engine or strip problematic tags automatically.
>
> Run **IVR Preview: SSML Reference** from the Command Palette for full interactive docs with copy-paste examples, or **SSML Demo — Polly Tag Explorer** to experiment with rate/pitch/volume sliders live.

### `say-as` Interpret Types

| Type | Input | Spoken As |
|:---|:---|:---|
| `cardinal` | `1234` | "one thousand two hundred thirty-four" |
| `ordinal` | `3` | "third" |
| `digits` | `1234` | "one two three four" |
| `characters` | `ABC` | "A B C" |
| `telephone` | `1-800-555-0199` | natural phone number |
| `date` | `03/15/2025` | "March fifteenth, twenty twenty-five" |
| `time` | `1:30pm` | "one thirty PM" |
| `fraction` | `3/5` | "three fifths" |
| `unit` | `100mph` | "one hundred miles per hour" |
| `address` | `123 Main St` | spoken street address |

---

## 🎙️ Neural Voices

<table>
<tr>
<td>

**🇺🇸 English (US)**
| Voice | Gender |
|:---|:---:|
| Joanna | F |
| Ruth | F |
| Kendra | F |
| Kimberly | F |
| Salli | F |
| Ivy | F |
| Matthew | M |
| Stephen | M |
| Joey | M |
| Justin | M |
| Kevin | M |

</td>
<td>

**🇬🇧 English (UK)**
| Voice | Gender |
|:---|:---:|
| Amy | F |
| Emma | F |
| Brian | M |

<br/>

**🇺🇸 Spanish (US)**
| Voice | Gender |
|:---|:---:|
| Lupe | F |
| Pedro | M |

</td>
</tr>
</table>

> Switch voices anytime — click the status bar (`IVR: Matthew (neural)`) or run **IVR Preview: Change Voice** from the Command Palette.

---

## ⚙️ All Settings

| Setting | Default | Description |
|:---|:---:|:---|
| `ivrPreview.payloadFile` | `./ivr-payload.json` | Path to JSON payload (relative to workspace root) |
| `ivrPreview.helpersFile` | `""` | Path(s) to helpers JS file(s) — string or array |
| `ivrPreview.aws.region` | `us-east-1` | AWS region |
| `ivrPreview.aws.voiceId` | `Joanna` | Polly voice ID |
| `ivrPreview.aws.engine` | `neural` | `neural` · `standard` · `long-form` · `generative` |
| `ivrPreview.aws.languageCode` | `en-US` | Language code (en-US, es-US, en-GB, etc.) |
| `ivrPreview.aws.accessKeyId` | `""` | AWS key (blank = credential chain) |
| `ivrPreview.aws.secretAccessKey` | `""` | AWS secret (blank = credential chain) |
| `ivrPreview.ssmlAutoDetect` | `true` | Detect SSML by `<speak>` tag |
| `ivrPreview.wrapInSpeakTags` | `false` | Auto-wrap output in `<speak>` |
| `ivrPreview.showRenderedScript` | `true` | Show rendered text in audio panel |

---

## 📋 Limits & Notes

- **3,000 character limit** per Polly request on neural voices. Use **Play Selection** to preview long scripts in sections.
- The preview panel reuses the same side panel — re-synthesizing updates it in place.
- AWS Polly charges apply per character. See [Amazon Polly Pricing](https://aws.amazon.com/polly/pricing/).

---

<div align="center">

**Built for IVR teams who are tired of deploying to hear their scripts.**

Made with ❤️ and Amazon Polly

</div>
