# Calc2Computer

A static GitHub Pages web app, Chrome Manifest V3 extension, and TI-84 Plus CE native C client. The browser app uses Web Serial at 9600 baud and the extension automates the Duck.ai website on a best-effort basis.

## Repository layout

```text
Calc2Computer/
├── index.html
├── README.md
├── Makefile
├── extension/
│   ├── manifest.json
│   ├── background.js
│   └── bridge.js
└── calculator/
    └── src/
        └── main.c
```

## 1. Publish the website with GitHub Pages

1. Create a GitHub repository named `Calc2Computer` (or another name).
2. Upload the **contents** of this folder to the repository root. `index.html` must be at the root, not inside another nested `Calc2Computer` directory.
3. In GitHub, open **Settings → Pages**.
4. Under **Build and deployment**, select **Deploy from a branch**.
5. Select branch `main`, folder `/ (root)`, and save.
6. Wait for deployment. The site will normally be `https://YOUR-USERNAME.github.io/Calc2Computer/`.

GitHub Pages supplies HTTPS, which is required for Web Serial outside localhost. No Python, localhost server, backend, API key, or build step is used by the website.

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
| Calculator → web | `Q|question` | Ask Duck.ai |
| Calculator → web | `S|query` | Open DuckDuckGo search |
| Web → calculator | `A_BEGIN` | Begin answer |
| Web → calculator | `A_DATA|text` | Answer chunk |
| Web → calculator | `A_END` | Finish answer |
| Calculator → web | `ACK|ANSWER_RECEIVED` | Answer received |

Within `A_DATA`, `~~` represents a literal tilde and `~n` represents a newline.

## Notes and limitations

- Duck.ai is a website, not a documented automation API. Its page layout can change; the extension's input detection and answer capture are best-effort and may need updating if Duck.ai changes its UI.
- The extension does not bypass sign-in, safety checks, rate limits, or other Duck.ai behavior.
- DuckDuckGo search opens the results page; it does not currently extract search-result text.
- GitHub Pages serves only the web app. The extension must still be installed locally in Chromium/Chrome.
- The calculator source is based on the previously working CEdev `usbdrvce`/`srldrvce` setup, but must be compiled against the exact CEdev/library versions installed on your machine. Hardware behavior cannot be verified from this package alone.
- The calculator display redraws clear each text row before printing, preventing stale trailing characters from remaining visible.
