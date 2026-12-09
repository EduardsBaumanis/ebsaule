# Instructions for AI assistants (ebsaule)

This file tells an AI coding assistant, such as Cloudflare's AI tools, how this project works and how to change it safely.

## What this project is

A small Cloudflare Worker that puts simple forms in front of a Google Sheet.

- `public/index.html` is a form ("Pievienot ierakstu") that adds a row with a first name (Vārds) and surname (Uzvārds).
- `public/Vārds.html` looks up the first name in a given row number.
- `src/worker.js` is the Worker. It handles the `/api/*` routes and serves everything else from `public/` through the `ASSETS` binding.

The user interface text is in **Latvian**. Keep new UI text in Latvian. Code, comments and API error messages are in English.

## Layout

```
wrangler.jsonc     Worker config: entry point, assets, SPREADSHEET_ID
src/worker.js      All server code (no framework, no npm dependencies)
public/            Static pages served as-is
```

There is no `package.json` and no build step. Use `npx wrangler` to run and deploy.

## API routes

| Method | Path          | What it does                                                            |
|--------|---------------|-------------------------------------------------------------------------|
| POST   | `/api/write`  | JSON body `{ "name", "surname" }`. Appends `[name, surname]` to columns A:B of the first sheet. |
| GET    | `/api/vards?row=N` | Returns `{ "row": N, "vards": <value of cell A N or null> }`.       |
| *      | anything else | Served from `public/`.                                                  |

Every API response is JSON. Errors look like `{ "error": "..." }` with status 400 (bad input), 502 (Google API failed) or 500 (anything else).

## Google Sheets access

- The Worker signs in as a Google **service account**. It builds and signs the JWT itself with Web Crypto (`getAccessToken`) and calls the Sheets REST API with `fetch`. Do not add `googleapis` or other Node libraries; they don't run in Workers.
- The spreadsheet ID is the `SPREADSHEET_ID` var in `wrangler.jsonc`. The spreadsheet must be shared with the service account's email as an Editor.
- The code always uses the **first tab** of the spreadsheet (`getFirstSheetTitle`).
- Writes use `valueInputOption=USER_ENTERED`, so a value that starts with `=` becomes a formula.

### Secrets

Two secrets are needed. They must never be committed.

| Name                            | What it is                                      |
|---------------------------------|-------------------------------------------------|
| `GOOGLE_SERVICE_ACCOUNT_EMAIL`  | The service account's `client_email`.           |
| `GOOGLE_PRIVATE_KEY`            | The service account's `private_key` (PEM). Literal `\n` sequences are accepted. |

- Production: `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_EMAIL` and `npx wrangler secret put GOOGLE_PRIVATE_KEY`.
- Local: put them in `.dev.vars` (already in `.gitignore`).
- `.gitignore` also excludes `ebskolasheet-*.json` (the downloaded key file) and `*.pem`. Keep it that way.

## Running and deploying

```sh
npx wrangler dev       # local, at http://localhost:8787
npx wrangler deploy    # production
```

## Rules for changes

1. Keep the Worker dependency-free and in `src/worker.js` unless it gets much bigger.
2. Validate all input in the Worker and return a JSON error with the right status code.
3. Never log, return or commit the private key or access tokens.
4. Changing the sheet's column layout affects the real spreadsheet. Say so clearly in the change description.
5. After changing `src/worker.js`, check it parses: `node --check src/worker.js`.

## Work in progress: photo upload

Branch `claude/bold-johnson-leba0p` adds an optional photo to the form. It is **not on `main` yet**. When it is merged:

- The form sends `multipart/form-data` with fields `name`, `surname` and an optional `photo` (JPEG, PNG or GIF, up to 5 MB). JSON bodies still work.
- The photo is stored in the R2 bucket `ebsaule-images` (binding `IMAGES`) under a random `<uuid>.<ext>` name.
- Column C of the row gets `=IMAGE("https://<worker-host>/img/<name>")`. The write range becomes `A:C`.
- `GET /img/<name>` serves the photo publicly, because Google's servers must be able to fetch it.
- Setup before deploying: enable R2 in the Cloudflare dashboard, then run `npx wrangler r2 bucket create ebsaule-images`.
- Images only show in the sheet when the form is used on the deployed URL, not on `localhost`.
