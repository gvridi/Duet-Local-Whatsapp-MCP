# Duet maintenance and troubleshooting

## 1. When WhatsApp Web breaks Duet (WA-JS mismatch)

**Symptom:** `account_status` or writes fail across accounts with an error like `n.UserPrefs.<something> is not a function` (writes return `uncertain` and nothing appears in the chat). With Duet connected, run `duet.mjs doctor` to compare enabled accounts’ live errors and installed WA-JS against the latest published version when available.

**Fix workflow:**
1. In the app source, run `npm install @wppconnect/wa-js@latest --save-exact` and `npm test`. Check WA-JS release notes; if a removed function is still called, add a guarded shim at the top of `wppAction` in `src/wpp-runtime.cjs` (see the existing `getMeLidUserOrThrow` shim).
2. Run `npm run smoke`. Close Duet and back up the previous app bundle before rebuilding with `npm run package`. Verify with `npm run verify:packaged`, open Duet (`duet.mjs open`), allow reconnection, and run `duet.mjs doctor`. Preserve `.duet-data`.
3. Reconcile `uncertain` sends with `get_operation`, `message_status` and history. The same key returns the journal record without resending. Missing history alone cannot prove failure. Never retry uncertainty with a new key or draft.

## 2. Updating and platform notes

- Update from the repository with `git pull`, `npm ci`, `npm test`, `npm run smoke`, and `npm run package` (with Duet closed). Keep `.duet-data` intact when updating. Never read, copy or modify it for ordinary tasks.
- **Windows 11:** Smart App Control can block unsigned packaged `.exe` builds (run from source with `npm start` if enabled), and profile paths deeper than ~95 characters can trigger WhatsApp Web's `"A database error occurred on your browser"` (`storageError` and possibly `warning` in `account_status`, `phase: "storage_error"` on reads). QR scanning cannot fix a storage failure. Source runs use a separate profile and MCP configuration. Keep the Duet folder path short — see `README.md`.
- WA-JS is pinned in `package.json`; public reference: https://wppconnect.io/wa-js/ . Never use arbitrary page evaluation or read internal credentials as a workaround for a failed capability.
