# Daily Checklist

A single-page kids' checklist (`index.html`, served by GitHub Pages). Progress is
stored in Upstash Redis through a small Cloudflare Worker, `gatekeeper/`, so the
database token never reaches the browser.

## Gatekeeper setup

The Worker (`checklist-gatekeeper`) only allows:

- `GET /api/get?key=…` and `POST /api/set {key, value, ex}`
- keys `checklist:<y>-<m>-<d>` (TTL up to 108000 s) and `week:<y>-<m>-<d>` (TTL up to 691200 s)
- values up to 10 KB
- CORS only for `ALLOWED_ORIGIN` (`https://seabrendan.github.io`, set in `gatekeeper/wrangler.toml`)

Everything else is refused. Run the tests with `cd gatekeeper && node --test`.

### 1. Deploy the Worker

1. In the Cloudflare dashboard (the same account as the potluck app), open
   **Workers & Pages → Create → Import a repository** and pick `SeaBrendan/Daily-checklist`.
2. Project name: `checklist-gatekeeper` (it must match `name` in `wrangler.toml`).
3. Under the build settings, set **Root directory** to `gatekeeper`, leave the build
   command empty and keep the deploy command `npx wrangler deploy`.
4. Deploy, then note the Worker's URL, e.g. `https://checklist-gatekeeper.<your-subdomain>.workers.dev`.

### 2. Add the two secrets

In the Worker, open **Settings → Variables and Secrets → Add**, choose type **Secret**, and add:

| Name            | Value                                                    |
|-----------------|----------------------------------------------------------|
| `UPSTASH_URL`   | the database's REST URL from the Upstash console          |
| `UPSTASH_TOKEN` | the database's REST token from the Upstash console        |

(Or from `gatekeeper/`: `npx wrangler secret put UPSTASH_URL`, then the same for `UPSTASH_TOKEN`.)
Never put these values in any file in this repo.

### 3. Point the page at the Worker

At the top of the `<script>` in `index.html`, set:

```js
const GATEKEEPER_URL = 'https://checklist-gatekeeper.<your-subdomain>.workers.dev';
```

(no trailing slash), commit it to `main`, and check that the page loads and saves (“✓ Saved”).

### 4. Reset the Upstash token (essential)

The old token was published in this public repo and **is still in the git history**,
so anyone can still use it until it is reset.

1. In the Upstash console, open the database and reset its REST token / credentials.
2. Copy the new token into the Worker's `UPSTASH_TOKEN` secret (step 2) and deploy if prompted.
3. Reload the page and tick a task to confirm it still saves.

You can also do step 4 before step 2, so you only enter the token once.
