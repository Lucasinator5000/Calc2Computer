# Calc2Computer

A static GitHub Pages web app, Chrome Manifest V3 extension, and TI-84 Plus CE native C client. The browser app uses Web Serial at 9600 baud and the extension automates the Duck.ai website on a best-effort basis.

## Repository layout

```text
Calc2Computer/
├── index.html
├── README.md
├── Makefile
├── src/
│   └── main.c
├── extension/
│   ├── manifest.json
│   ├── background.js
│   └── bridge.js
└── .github/
    └── workflows/
        └── build-release-pages.yml
```

## 1. Automatic build, release, and website deployment

The GitHub Actions workflow in `.github/workflows/build-release-pages.yml` installs CEdev, compiles the calculator program, packages the extension, and deploys the static website. It runs on pushes to `main`, version tags (`v*`), and manual workflow dispatches. A successful main-branch run also publishes a GitHub Release containing the calculator `.8xp`, an extension ZIP (with `manifest.json` at the ZIP root, ready to extract and load unpacked), a source ZIP, and extension installation notes.

For the first deployment, open **Settings → Pages** and set **Source** to **GitHub Actions** if it is not already selected. The workflow publishes the repository root. The expected website address is `https://YOUR-USERNAME.github.io/Calc2Computer/`.

GitHub Pages supplies HTTPS, which is required for Web Serial outside localhost. No Python server, localhost backend, or API key is used. The website itself is static; the calculator C build runs on GitHub's hosted runner.

## 2. Install the Chrome/Chromium extension

1. Open `chrome://extensions` (or `chromium://extensions`).
2. Enable **Developer mode**.
3. Choose **Load unpacked**.
4. Select this repository's `extension` folder (the folder containing `manifest.json`).
5. Keep the extension enabled.
6. Open the deployed GitHub Pages URL in the same browser.

The manifest currently grants the page bridge on `https://*.github.io/*`. If you use a custom domain, add that exact host pattern to both `host_permissions` and `content_scripts.matches` in `extension/manifest.json`, then reload the unpacked extension.

## 3. Build the calculator program

Use a CEdev environment with the `usbdrvce` and `srldrvce` libraries installed. The CEdev source file is in the root `src/` folder. From the repository root:

```sh
make clean
make
```

Transfer the generated `.8xp` program to the TI-84 Plus CE and run it. The Makefile uses the standard CEdev `cedev-config --makefile` include and the known `USB_DEFAULT_INIT_FLAGS` constant.

## 4. Connect the calculator

1. Run Calc2Computer on the calculator.
2. Open the GitHub Pages site in Chromium/Chrome.
3. Open **Calculator → Select USB device** and choose the calculator.
4. Wait for **Connected** / **Verified** status on the web app and calculator.

The browser does not report a completed connection merely because `port.open()` succeeds. Both sides must complete this handshake:

```text
Calculator -> Web app: CALC_HELLO
Web app -> Calculator: APP_HELLO
Calculator -> Web app: CALC_CONFIRM
Web app -> Calculator: APP_ACK
```

Only after receiving `APP_ACK` does the calculator mark the link verified. The web app marks it verified after receiving `CALC_CONFIRM` and sending `APP_ACK`.

## Serial protocol

All lines end with `\n` at 9600 baud.

| Direction | Line | Meaning |
|---|---|---|
| Calculator → web | `Q|question` | Ask in the current Duck.ai chat |
| Calculator → web | `S|query` | Search DuckDuckGo and return extracted results |\n| Calculator → web | `NEW_CHAT` | Start a fresh Duck.ai conversation |
| Web → calculator | `A_BEGIN` | Begin answer |
| Web → calculator | `A_DATA|text` | Answer chunk |
| Web → calculator | `A_END` | Finish answer |
| Calculator → web | `ACK|ANSWER_RECEIVED` | Answer received |

Within `A_DATA`, `~~` represents a literal tilde and `~n` represents a newline.

## Notes and limitations

- Duck.ai is a website, not a documented automation API. Its page layout can change; the extension's input detection and answer capture are best-effort and may need updating if Duck.ai changes its UI.
- The extension does not bypass sign-in, safety checks, rate limits, or other Duck.ai behavior.
- DuckDuckGo result extraction is best-effort and depends on the current search-page layout. Results are returned to the web app and can be transferred to the calculator reader.
- GitHub Pages serves only the web app. The extension must still be installed locally in Chromium/Chrome.
- The calculator source is based on the previously working CEdev `usbdrvce`/`srldrvce` setup, but must be compiled against the exact CEdev/library versions installed on your machine. Hardware behavior cannot be verified from this package alone.
- The calculator UI uses pixel-positioned small-font drawing, a scrollable answer reader, a navigable menu, and TI-style one-shot ALPHA / ALPHA-lock text entry.


## Calc2Computer 1.4.0 reliability update

- Duck.ai requests now run inside a dedicated Duck.ai page content script.
- The website receives an immediate job acknowledgement; the answer is delivered separately when the page observer detects a completed response. This avoids holding the original extension message channel open during AI generation.
- Install the extension by extracting the complete `Calc2Computer-Extension.zip` folder and loading that folder with Developer mode enabled at `chrome://extensions`.
- After updating, click Reload on the extension and refresh the Calc2Computer GitHub Pages tab. Existing Duck.ai tabs should be refreshed too so the new Duck.ai content script is loaded.
- Calculator full-screen views clear before drawing. Text rows are clipped to the display width, and the answer reader uses fixed vertical spacing to prevent line collisions.


## Calc2Computer 1.4.0 display and answer-capture update

- Duck.ai answer extraction now targets Duck.ai's assistant-turn elements (including the `-assistant-message-` IDs) and waits for the assistant response to finish streaming before returning it.
- Existing assistant messages are recorded before submission so the extension only forwards the new answer for the current question.
- The calculator uses a more conservative fixed-pitch layout: 38-character reader/input rows, 12-pixel vertical spacing, and normalized incoming line endings/control characters.
- The GitHub Actions build is the compile check; the new screen spacing still needs to be confirmed on the physical calculator.
