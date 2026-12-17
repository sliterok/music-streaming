import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs before any test module is imported (bunfig.toml preload): the server
// modules read these at import time. Explicit empty values also stop the
// project's .env from injecting real OAuth/TURN credentials into tests.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torrent-radio-test-"));
process.env.RADIO_DB_PATH = path.join(dir, "catalog.db");
process.env.SESSION_SECRET = "test-session-secret";
process.env.GITHUB_CLIENT_ID = "";
process.env.GITHUB_CLIENT_SECRET = "";
process.env.ENABLE_DEV_LOGIN = "1";
process.env.CF_TURN_KEY_ID = "";
process.env.CF_TURN_TOKEN_ID = "";
process.env.CF_TURN_API_TOKEN = "";
process.env.CLOUDFLARE_TURN_KEY_ID = "";
process.env.CLOUDFLARE_TURN_API_TOKEN = "";
process.env.LOCAL_ALLOWED_ORIGINS = "";
process.env.TEST_TMP_DIR = dir;
