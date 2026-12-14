# Mail client — οδηγίες για αλλαγές

Electron app (Windows) με εμφάνιση Apple Mail, IMAP/SMTP (προεπιλογή Cosmote).

- `main.js`: IMAP (imapflow), SMTP (nodemailer), cache, IDLE, auto-update (electron-updater).
- `preload.js`: γέφυρα `window.api` (μόνο `invoke` και επιτρεπόμενα κανάλια `on`).
- `renderer/`: `index.html`/`app.js` (κύριο παράθυρο), `compose.html`/`compose.js` (σύνταξη), `styles.css`, `icons.js`, `util.js`.

## Κάθε φορά που αλλάζει κάτι: νέα έκδοση

Οι εγκατεστημένες εφαρμογές ενημερώνονται από τα GitHub Releases. Για να φτάσει μια αλλαγή στον χρήστη:

1. Αύξησε το `version` στο `package.json` (π.χ. 1.0.3 → 1.0.4).
2. Ενημέρωσε το `CHANGELOG.md`.
3. `git commit`, μετά `git tag vX.Y.Z` (ίδιο με το version) και `git push origin main --tags`.
4. Το workflow `.github/workflows/release.yml` χτίζει σε Windows και δημοσιεύει το Release (`Mail-Setup-X.Y.Z.exe` + `latest.yml`).
5. Η εφαρμογή το βρίσκει μόνη της στην εκκίνηση / κάθε 4 ώρες ή από Ρυθμίσεις → Ενημερώσεις → «Έλεγχος για ενημερώσεις».

Το tag πρέπει να ταιριάζει με το version, αλλιώς το electron-builder δεν ανεβάζει τα αρχεία στο σωστό release.

## Τοπική εκτέλεση
`npm install` και μετά `npm start`. Για build χωρίς δημοσίευση στα Windows: `npm run dist`.
